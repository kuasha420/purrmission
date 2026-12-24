import type { ServiceDependencies } from './types.js';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type {
  TOTPAccount,
  TOTPAccountMetadata,
  TOTPLinkConsent,
  TOTPDelegationConsent,
  Principal,
  Capability,
  CapabilityContext,
  EvaluationResult,
} from '../models.js';
import { logger } from '../../logging/logger.js';
import { AuditService } from '../audit.js';
import { AccessDeniedError, ForbiddenError } from '../auth.js';
import { ResourceNotFoundError, ConflictError, NotFoundError } from '../errors.js';
import { hasCapability } from '../policy.js';
import {
  audienceForPrincipal,
  authFamilyForPrincipal,
  createDiscordPrincipal,
  validatePrincipal,
} from '../principal.js';
import { generateTOTPCode } from '../totp.js';
import { resolveTargetVersions } from '../target_versions.js';
import { correlationStorage } from '../../logging/correlationContext.js';
import {
  boundedConsentExpiry,
  CODE_OPERATION,
  createTOTPLinkEnvelope,
  parseTOTPDelegationPolicy,
  validateTOTPLinkEnvelope,
} from '../totp_custody.js';

export class TotpService {
  readonly deps: ServiceDependencies;
  private readonly audit: AuditService;

  constructor(deps: ServiceDependencies) {
    this.deps = deps;
    this.audit = deps.audit;
  }

  private async runTransaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.deps.repositories.transaction(callback);
  }

  private async evaluateCapability(
    principal: Principal,
    capability: Capability,
    context: CapabilityContext
  ): Promise<EvaluationResult> {
    return hasCapability(this.deps.repositories, principal, capability, context);
  }

  /**
   * Link a TOTP account to a resource using a one-time consent token.
   */
  async linkTOTPAccount(
    resourceId: string,
    totpAccountId: string,
    principal: Principal,
    consentId: string
  ): Promise<void> {
    const { repositories } = this.deps;
    const decision = await this.evaluateCapability(principal, 'totp.link.manage', {
      resourceId,
      totpAccountId,
      totpLinkOperation: 'LINK',
    });
    if (!decision.allowed || decision.decisionCode !== 'ALLOW') {
      const viewDecision = await this.evaluateCapability(principal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(decision.safeExplanation);
    }
    await this.runTransaction(async (tx) => {
      const [resource, account, consent] = await Promise.all([
        repositories.resources.findById(resourceId, tx),
        repositories.totp.findMetadataById(totpAccountId, tx),
        repositories.totp.findLinkConsentById(consentId, tx),
      ]);
      if (!resource || !account || !consent) {
        throw new ForbiddenError('Invalid TOTP link consent.');
      }
      if (resource.totpAccountId || consent.usedAt || consent.accountVersion !== account.version) {
        throw new ConflictError('TOTP resource is already linked or link consent is stale/used.');
      }
      if (
        consent.expiresAt <= new Date() ||
        consent.resourceId !== resourceId ||
        consent.accountId !== totpAccountId ||
        consent.ownerDiscordUserId !== account.ownerDiscordUserId ||
        consent.initiatingResourceOwnerId !== principal.subjectId
      ) {
        throw new ForbiddenError('TOTP link consent is expired or does not match the link.');
      }
      const envelope = createTOTPLinkEnvelope({
        consentId,
        resourceId,
        initiatingResourceOwnerId: principal.subjectId,
        accountOwnerDiscordUserId: account.ownerDiscordUserId,
        accountVersion: account.version,
        linkPolicyVersion: consent.linkPolicyVersion,
        delegationPolicy: parseTOTPDelegationPolicy(consent.delegationPolicy),
      });
      if (!(await repositories.totp.useLinkConsent(consentId, tx))) {
        throw new ConflictError('TOTP link consent was already consumed or expired.');
      }
      await repositories.resources.update(
        resourceId,
        {
          totpAccountId,
          totpDelegationEnvelope: envelope,
          totpLinkVersion: envelope.linkPolicyVersion,
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_LINK',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.link',
          outcomeCode: 'SUCCESS',
          capability: 'totp.link.manage',
          decisionCode: 'ALLOW',
          reasonCode: decision.reasonCode,
          authoritySources: decision.authoritySources,
          targetType: 'TOTP_ACCOUNT',
          targetId: totpAccountId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { totpAccountId, consentId },
        },
        tx
      );
    });
  }

  /**
   * Unlink TOTP account from a resource.
   */
  async unlinkTOTPAccount(resourceId: string, principal: Principal): Promise<void> {
    const { repositories } = this.deps;
    const actorPrincipal = principal;
    const actorId = actorPrincipal.subjectId;

    // Look up metadata internally (never leaked to unauthorized callers) so TOTP custody owners
    // without Resource Owner / resource.view roles can exercise self-unlink per KB §6.7.
    const resource = await repositories.resources.findMetadataById(resourceId);

    const unlinkDecision = await this.evaluateCapability(actorPrincipal, 'totp.link.manage', {
      resourceId,
      totpAccountId: resource?.totpAccountId ?? undefined,
      totpLinkOperation: 'UNLINK',
    });
    if (!unlinkDecision.allowed || unlinkDecision.decisionCode !== 'ALLOW') {
      const viewDecision = await this.evaluateCapability(actorPrincipal, 'resource.view', {
        resourceId,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(unlinkDecision.safeExplanation);
    }

    if (!resource) {
      throw new NotFoundError(`Resource not found: ${resourceId}`);
    }

    if (!resource.totpAccountId) {
      throw new NotFoundError('Resource is not linked to any TOTP account.');
    }

    // Update the resource to remove the linked TOTP account
    try {
      await this.runTransaction(async (tx) => {
        await repositories.resources.update(
          resourceId,
          { totpAccountId: null, totpDelegationEnvelope: null },
          tx
        );

        await this.audit.log(
          {
            eventFamily: 'TOTP_LIFECYCLE',
            eventType: 'TOTP_UNLINK',
            surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
            operation: 'totp.unlink',
            outcomeCode: 'SUCCESS',
            capability: 'totp.link.manage',
            decisionCode: 'ALLOW',
            reasonCode: unlinkDecision.reasonCode,
            authoritySources: unlinkDecision.authoritySources,
            targetType: 'TOTP_ACCOUNT',
            targetId: resource.totpAccountId,
            actorType: actorPrincipal.type,
            principalId: actorPrincipal.id,
            actorId,
            authKind: actorPrincipal.authKind,
            resourceId,
            payload: {},
          },
          tx
        );
      });
    } catch (err) {
      logger.error('Failed to unlink TOTP account atomically', {
        resourceId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err; // Fail closed
    }

    logger.info('Unlinked TOTP account from resource', {
      resourceId,
    });
  }

  /**
   * Get the linked TOTP account for a resource.
   */
  async hasLinkedTOTP(resourceId: string): Promise<boolean> {
    const { repositories } = this.deps;

    const resource = await repositories.resources.findById(resourceId);
    if (!resource || !resource.totpAccountId) {
      return false;
    }
    const account = await repositories.totp.findMetadataById(resource.totpAccountId);
    if (!account) {
      return false;
    }
    const envelope = validateTOTPLinkEnvelope(resource.totpDelegationEnvelope);
    if (!envelope) {
      return false;
    }
    return (
      envelope.resourceId === resource.id &&
      envelope.accountOwnerDiscordUserId === account.ownerDiscordUserId &&
      envelope.accountVersion === account.version &&
      envelope.linkPolicyVersion === resource.totpLinkVersion
    );
  }

  /**
   * Create a link consent for a TOTP account.
   */
  async createTOTPLinkConsent(
    accountId: string,
    resourceId: string,
    principal: Principal,
    initiatingResourceOwnerId: string,
    delegationPolicyInput: Record<string, unknown>
  ): Promise<TOTPLinkConsent> {
    const authority = await hasCapability(
      this.deps.repositories,
      principal,
      'totp.account.manage',
      { totpAccountId: accountId }
    );
    if (!authority.allowed || authority.decisionCode !== 'ALLOW') {
      throw new ForbiddenError(authority.safeExplanation);
    }
    const [account, resource] = await Promise.all([
      this.deps.repositories.totp.findMetadataById(accountId),
      this.deps.repositories.resources.findMetadataById(resourceId),
    ]);
    if (!account || !resource || account.ownerDiscordUserId !== principal.subjectId) {
      throw new ForbiddenError('Only the authenticated TOTP custody owner can consent to linking.');
    }
    const initiatingOwnerAuthority = await hasCapability(
      this.deps.repositories,
      createDiscordPrincipal(initiatingResourceOwnerId),
      'totp.link.manage',
      {
        resourceId,
        totpAccountId: accountId,
        totpLinkOperation: 'LINK',
      }
    );
    if (!initiatingOwnerAuthority.allowed || initiatingOwnerAuthority.decisionCode !== 'ALLOW') {
      throw new ForbiddenError(
        'Link consent must name a current Resource or Project owner as its initiator.'
      );
    }
    const delegationPolicy = parseTOTPDelegationPolicy(delegationPolicyInput);
    return this.runTransaction(async (tx) => {
      const consent = await this.deps.repositories.totp.createLinkConsent(
        {
          accountId,
          resourceId,
          ownerDiscordUserId: principal.subjectId,
          initiatingResourceOwnerId,
          accountVersion: account.version,
          linkPolicyVersion: crypto.randomUUID(),
          delegationPolicy,
          expiresAt: boundedConsentExpiry(),
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_LINK_CONSENT_CREATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.link-consent.create',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['TOTP_OWNER'],
          targetType: 'TOTP_ACCOUNT',
          targetId: accountId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId,
          payload: { delegationEnabled: delegationPolicy.allowDelegation },
        },
        tx
      );
      return consent;
    });
  }

  /**
   * Create a personal TOTP account and its required audit event in one transaction.
   * Secret and recovery material are deliberately excluded from the event envelope.
   */
  async createTOTPAccount(
    input: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>,
    principal: Principal
  ): Promise<TOTPAccount> {
    if (!validatePrincipal(principal).valid) {
      throw new ForbiddenError('Authenticated TOTP custody principal is invalid.');
    }
    if (input.ownerDiscordUserId !== principal.subjectId) {
      throw new ForbiddenError('A TOTP account can only be created for the authenticated user.');
    }

    return this.runTransaction(async (tx) => {
      const account = await this.deps.repositories.totp.create(input, tx);
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_ACCOUNT_CREATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.account.create',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'TOTP_ACCOUNT',
          targetId: account.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: { accountName: account.accountName, issuerPresent: Boolean(account.issuer) },
        },
        tx
      );
      return account;
    });
  }

  /**
   * Read metadata for a personal TOTP account without decrypting seed or backup material.
   * Returns null if missing or caller is not the personal TOTP owner (anti-enumeration).
   */
  async getTOTPAccountMetadata(
    totpAccountId: string,
    principal: Principal
  ): Promise<TOTPAccountMetadata | null> {
    if (!validatePrincipal(principal).valid) {
      throw new ForbiddenError('Authenticated TOTP custody principal is invalid.');
    }
    const account = await this.deps.repositories.totp.findMetadataById(totpAccountId);
    if (!account || account.ownerDiscordUserId !== principal.subjectId) {
      return null;
    }
    const decision = await hasCapability(this.deps.repositories, principal, 'totp.metadata.read', {
      totpAccountId,
    });
    if (!decision.allowed || !decision.authoritySources.includes('TOTP_OWNER')) {
      return null;
    }
    return account;
  }

  /**
   * Update non-sensitive personal TOTP account metadata (accountName, issuer) without
   * decrypting the seed or backup key.
   */
  async updateTOTPAccountMetadata(
    totpAccountId: string,
    data: { accountName?: string; issuer?: string | null },
    principal: Principal
  ): Promise<TOTPAccountMetadata> {
    if (!validatePrincipal(principal).valid) {
      throw new ForbiddenError('Authenticated TOTP custody principal is invalid.');
    }
    const existing = await this.deps.repositories.totp.findMetadataById(totpAccountId);
    if (!existing || existing.ownerDiscordUserId !== principal.subjectId) {
      throw new NotFoundError('TOTP account not found');
    }
    const authority = await hasCapability(
      this.deps.repositories,
      principal,
      'totp.account.manage',
      { totpAccountId }
    );
    if (!authority.allowed || authority.decisionCode !== 'ALLOW') {
      throw new ForbiddenError(authority.safeExplanation);
    }

    return this.runTransaction(async (tx) => {
      const updated = await this.deps.repositories.totp.updateMetadata(totpAccountId, data, tx);
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_ACCOUNT_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.account.update',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['TOTP_OWNER'],
          targetType: 'TOTP_ACCOUNT',
          targetId: updated.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: { accountName: updated.accountName },
        },
        tx
      );
      return updated;
    });
  }

  /**
   * Delete a personal TOTP account atomically with required audit logging.
   */
  async deleteTOTPAccount(totpAccountId: string, principal: Principal): Promise<void> {
    if (!validatePrincipal(principal).valid) {
      throw new ForbiddenError('Authenticated TOTP custody principal is invalid.');
    }
    const existing = await this.deps.repositories.totp.findMetadataById(totpAccountId);
    if (!existing || existing.ownerDiscordUserId !== principal.subjectId) {
      throw new NotFoundError('TOTP account not found');
    }
    const authority = await hasCapability(
      this.deps.repositories,
      principal,
      'totp.account.manage',
      { totpAccountId }
    );
    if (!authority.allowed || authority.decisionCode !== 'ALLOW') {
      throw new ForbiddenError(authority.safeExplanation);
    }

    await this.runTransaction(async (tx) => {
      await this.deps.repositories.totp.deleteById(totpAccountId, tx);
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_ACCOUNT_DELETE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.account.delete',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['TOTP_OWNER'],
          targetType: 'TOTP_ACCOUNT',
          targetId: totpAccountId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: { accountName: existing.accountName },
        },
        tx
      );
    });
  }

  /** Update personal TOTP metadata without ever putting recovery material in audit or logs. */
  async updateTOTPAccount(account: TOTPAccount, principal: Principal): Promise<TOTPAccount> {
    if (!validatePrincipal(principal).valid) {
      throw new ForbiddenError('Authenticated TOTP custody principal is invalid.');
    }
    const current = await this.deps.repositories.totp.findMetadataById(account.id);
    if (
      !current ||
      current.ownerDiscordUserId !== principal.subjectId ||
      account.ownerDiscordUserId !== current.ownerDiscordUserId
    ) {
      throw new ForbiddenError('Only the TOTP account owner can update the account.');
    }

    return this.runTransaction(async (tx) => {
      const updated = await this.deps.repositories.totp.update(account, tx);
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_ACCOUNT_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.account.update',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['AUTHENTICATED_SUBJECT'],
          targetType: 'TOTP_ACCOUNT',
          targetId: updated.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: {
            accountName: updated.accountName,
            backupKeyConfigured: Boolean(updated.backupKey),
          },
        },
        tx
      );
      return updated;
    });
  }

  async updateTOTPBackupKey(
    accountName: string,
    backupKey: string,
    principal: Principal
  ): Promise<TOTPAccountMetadata> {
    const account = await this.deps.repositories.totp.findMetadataByOwnerAndName(
      principal.subjectId,
      accountName
    );
    if (!account || account.ownerDiscordUserId !== principal.subjectId) {
      throw new ForbiddenError('Only the TOTP account owner can update the backup key.');
    }
    const authority = await hasCapability(
      this.deps.repositories,
      principal,
      'totp.account.manage',
      { totpAccountId: account.id }
    );
    if (!authority.allowed || authority.decisionCode !== 'ALLOW') {
      throw new ForbiddenError(authority.safeExplanation);
    }
    return this.runTransaction(async (tx) => {
      const updated = await this.deps.repositories.totp.updateBackupKey(account.id, backupKey, tx);
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_ACCOUNT_UPDATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.backup-key.update',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['TOTP_OWNER'],
          targetType: 'TOTP_ACCOUNT',
          targetId: updated.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          payload: { accountName: updated.accountName, backupKeyConfigured: true },
        },
        tx
      );
      return updated;
    });
  }

  /**
   * Create a delegation consent token.
   */
  async createTOTPDelegationConsent(
    input: {
      resourceId: string;
      requesterId: string;
      operation: string;
      authFamily: string;
      audience: string;
    },
    principal: Principal
  ): Promise<TOTPDelegationConsent> {
    // Evaluate capability outside the interactive SQLite transaction to avoid single-connection deadlock
    const resourceMeta = await this.deps.repositories.resources.findMetadataById(input.resourceId);
    if (!resourceMeta?.totpAccountId) {
      const canView = await hasCapability(this.deps.repositories, principal, 'resource.view', {
        resourceId: input.resourceId,
      });
      if (!canView.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new NotFoundError('No linked TOTP account.');
    }
    const authority = await hasCapability(
      this.deps.repositories,
      principal,
      'totp.account.manage',
      { totpAccountId: resourceMeta.totpAccountId }
    );
    if (!authority.allowed || authority.decisionCode !== 'ALLOW') {
      const canView = await hasCapability(this.deps.repositories, principal, 'resource.view', {
        resourceId: input.resourceId,
      });
      if (!canView.allowed) {
        throw new NotFoundError('Resource not found');
      }
      throw new ForbiddenError(authority.safeExplanation);
    }

    return this.runTransaction(async (tx) => {
      const resource = await this.deps.repositories.resources.findById(input.resourceId, tx);
      if (!resource?.totpAccountId) throw new NotFoundError('No linked TOTP account.');
      const account = await this.deps.repositories.totp.findMetadataById(
        resource.totpAccountId,
        tx
      );
      const envelope = validateTOTPLinkEnvelope(resource.totpDelegationEnvelope);
      if (
        !account ||
        !envelope ||
        account.ownerDiscordUserId !== principal.subjectId ||
        envelope.accountOwnerDiscordUserId !== principal.subjectId ||
        envelope.accountVersion !== account.version ||
        envelope.resourceId !== resource.id ||
        envelope.linkPolicyVersion !== resource.totpLinkVersion
      )
        throw new ForbiddenError('Only the current authenticated custody owner may delegate.');
      const policy = envelope.delegationPolicy;
      if (
        !policy.allowDelegation ||
        input.operation !== CODE_OPERATION ||
        !policy.allowedOperations.includes(CODE_OPERATION) ||
        !policy.allowedAuthFamilies.includes(input.authFamily) ||
        !policy.allowedAudiences.includes(input.audience)
      )
        throw new ForbiddenError('The current TOTP link policy does not permit this delegation.');
      const expiresAt = boundedConsentExpiry();
      const maxGrantExpiresAt = new Date(
        Math.min(expiresAt.getTime(), Date.now() + policy.maxGrantTtlSeconds * 1000)
      );
      const consent = await this.deps.repositories.totp.createDelegationConsent(
        {
          resourceId: resource.id,
          totpAccountId: account.id,
          operation: CODE_OPERATION,
          requesterId: input.requesterId,
          ownerDiscordUserId: principal.subjectId,
          authFamily: input.authFamily,
          audience: input.audience,
          accountVersion: account.version,
          linkVersion: resource.totpLinkVersion,
          maxGrantExpiresAt,
          expiresAt,
        },
        tx
      );
      await this.audit.log(
        {
          eventFamily: 'TOTP_LIFECYCLE',
          eventType: 'TOTP_DELEGATION_CONSENT_CREATE',
          surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
          operation: 'totp.delegation-consent.create',
          outcomeCode: 'SUCCESS',
          capability: 'totp.account.manage',
          decisionCode: 'ALLOW',
          reasonCode: 'AUTHENTICATED_SUBJECT',
          authoritySources: ['TOTP_OWNER'],
          targetType: 'TOTP_ACCOUNT',
          targetId: account.id,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: resource.id,
          payload: {
            action: CODE_OPERATION,
            authFamily: input.authFamily,
            audience: input.audience,
          },
        },
        tx
      );
      return consent;
    });
  }

  /**
   * Generate and reveal a TOTP code if authorized.
   */
  async revealTOTPCode(
    resourceId: string,
    principal: Principal,
    grantId?: string,
    consentId?: string
  ): Promise<string> {
    const { repositories } = this.deps;
    const userPrincipal = principal;
    const actorId = userPrincipal.subjectId;

    // Evaluate capability and visibility BEFORE checking resource existence or TOTP link state
    const evalResult = await hasCapability(repositories, userPrincipal, 'totp.code.read', {
      resourceId,
    });
    const hasDirectAuthority = evalResult.allowed && evalResult.decisionCode === 'ALLOW';

    if (!hasDirectAuthority && !grantId) {
      const viewResult = await hasCapability(repositories, userPrincipal, 'resource.view', {
        resourceId,
      });
      if (!viewResult.allowed) {
        throw new NotFoundError('Resource not found');
      }
    }

    const resource = await repositories.resources.findById(resourceId);
    if (!resource || !resource.totpAccountId) {
      if (!hasDirectAuthority) {
        const viewResult = await hasCapability(repositories, userPrincipal, 'resource.view', {
          resourceId,
        });
        if (!viewResult.allowed) {
          throw new NotFoundError('Resource not found');
        }
      }
      throw new NotFoundError('No 2FA account linked to this resource.');
    }

    const accountMetadata = await repositories.totp.findMetadataById(resource.totpAccountId);
    if (!accountMetadata) {
      if (!hasDirectAuthority) {
        const viewResult = await hasCapability(repositories, userPrincipal, 'resource.view', {
          resourceId,
        });
        if (!viewResult.allowed) {
          throw new NotFoundError('Resource not found');
        }
      }
      throw new NotFoundError('TOTP account not found.');
    }

    const linkEnvelope = validateTOTPLinkEnvelope(resource.totpDelegationEnvelope);
    const linkIsCurrent = Boolean(
      linkEnvelope &&
      linkEnvelope.resourceId === resource.id &&
      linkEnvelope.accountOwnerDiscordUserId === accountMetadata.ownerDiscordUserId &&
      linkEnvelope.accountVersion === accountMetadata.version &&
      linkEnvelope.linkPolicyVersion === resource.totpLinkVersion
    );
    let consumedGrantId: string | null = null;

    const canSeeGrantDenial = async (suppliedGrantId?: string): Promise<boolean> => {
      const viewResult = await hasCapability(repositories, userPrincipal, 'resource.view', {
        resourceId,
      });
      if (viewResult.allowed) return true;
      if (suppliedGrantId && repositories.approvalGrants) {
        const grant = await repositories.approvalGrants.findById(suppliedGrantId);
        if (grant && grant.resourceId === resourceId && grant.requesterId === actorId) {
          return true;
        }
      }
      return false;
    };

    if (hasDirectAuthority && linkIsCurrent) {
      // Direct access allowed (Resource Owner or Custody Owner)
    } else if (grantId && linkIsCurrent) {
      // Delegated access via Approval Grant
      const targetVersions = await resolveTargetVersions(
        repositories,
        resourceId,
        'totp.code.read'
      );
      if (!targetVersions) {
        if (!(await canSeeGrantDenial(grantId))) {
          throw new NotFoundError('Resource not found');
        }
        throw new ForbiddenError('Resource target versions could not be resolved.');
      }

      const authFamily = authFamilyForPrincipal(userPrincipal);
      const audience = audienceForPrincipal(userPrincipal);

      const approvalService = this.deps.approval;
      if (!approvalService) {
        throw new ForbiddenError(
          'Approval service dependency not available for grant consumption.'
        );
      }

      try {
        await this.runTransaction(async (tx) => {
          await approvalService.consumeGrant(
            grantId,
            userPrincipal,
            'totp.code.read',
            targetVersions.targetVersion,
            targetVersions.policyVersion,
            {
              requiredAuthFamily: authFamily,
              requiredAudience: audience,
            },
            tx
          );
        });
      } catch (err) {
        if (err instanceof AccessDeniedError || err instanceof ConflictError) {
          if (!(await canSeeGrantDenial(grantId))) {
            throw new NotFoundError('Resource not found');
          }
          throw new ForbiddenError(err.message);
        }
        throw err;
      }
      consumedGrantId = grantId;
    } else {
      void consentId;
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'TOTP_REVEAL_DENIED',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'totp.code.reveal',
        outcomeCode: 'DENIED',
        capability: 'totp.code.read',
        decisionCode: 'DENY',
        reasonCode: linkIsCurrent ? evalResult.reasonCode : 'TARGET_SCOPE_MISMATCH',
        authoritySources: evalResult.authoritySources,
        targetType: 'TOTP_ACCOUNT',
        targetId: accountMetadata.id,
        actorType: userPrincipal.type,
        principalId: userPrincipal.id,
        actorId,
        authKind: userPrincipal.authKind,
        resourceId,
        payload: {
          reason: !linkIsCurrent
            ? 'Stale TOTP link'
            : grantId
              ? 'Invalid or unauthorized approval grant'
              : 'No direct TOTP code authority or approval grant',
        },
      });
      if (!hasDirectAuthority && !(await canSeeGrantDenial(grantId))) {
        throw new NotFoundError('Resource not found');
      }
      if (!linkIsCurrent) {
        throw new ForbiddenError(
          'The TOTP link consent is stale or malformed; relink before revealing codes.'
        );
      }
      throw new ForbiddenError(
        'Delegated TOTP reveal requires a valid, unconsumed approval grant.'
      );
    }

    const revealAuditBase = {
      eventFamily: 'TOTP_LIFECYCLE' as const,
      eventType: 'TOTP_CODE_REVEAL' as const,
      surface: correlationStorage.getStore()?.surface ?? ('DOMAIN' as const),
      operation: 'totp.code.reveal',
      capability: 'totp.code.read' as const,
      decisionCode: 'ALLOW' as const,
      reasonCode: consumedGrantId ? ('GRANT' as const) : evalResult.reasonCode,
      authoritySources: consumedGrantId
        ? (['APPROVAL_GRANT'] as const)
        : evalResult.authoritySources,
      targetType: 'TOTP_ACCOUNT' as const,
      targetId: accountMetadata.id,
      actorType: userPrincipal.type,
      principalId: userPrincipal.id,
      actorId,
      authKind: userPrincipal.authKind,
      resourceId,
      grantId: consumedGrantId,
      payload: { totpAccountId: accountMetadata.id },
    };

    // Persist fail-closed authorized-reveal intent BEFORE decrypting custody data
    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: 'QUEUED',
    });

    let code: string;
    try {
      const account = await repositories.totp.findById(resource.totpAccountId);
      if (!account || account.version !== accountMetadata.version) {
        throw new ConflictError('TOTP account changed during authorization.');
      }
      code = generateTOTPCode(account);
    } catch (err) {
      try {
        await this.audit.log({
          ...revealAuditBase,
          authoritySources: [...revealAuditBase.authoritySources],
          outcomeCode: 'FAILURE',
        });
      } catch (auditErr) {
        logger.error('Failed to record TOTP_CODE_REVEAL failure outcome', {
          resourceId,
          totpAccountId: accountMetadata.id,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      throw err;
    }

    await this.audit.log({
      ...revealAuditBase,
      authoritySources: [...revealAuditBase.authoritySources],
      outcomeCode: 'SUCCESS',
    });

    return code;
  }

  /** Reveal a personal current code. This path never accepts Resource or grant authority. */
  async revealPersonalTOTPCode(totpAccountId: string, principal: Principal): Promise<string> {
    const decision = await hasCapability(this.deps.repositories, principal, 'totp.code.read', {
      totpAccountId,
    });
    if (!decision.allowed || decision.decisionCode !== 'ALLOW') {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'TOTP_REVEAL_DENIED',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'totp.personal-code.reveal',
        outcomeCode: 'DENIED',
        capability: 'totp.code.read',
        decisionCode: 'DENY',
        reasonCode: decision.reasonCode,
        authoritySources: decision.authoritySources,
        targetType: 'TOTP_ACCOUNT',
        targetId: totpAccountId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        payload: { reason: 'Personal TOTP owner required' },
      });
      throw new ForbiddenError(decision.safeExplanation);
    }
    const accountMetadata = await this.deps.repositories.totp.findMetadataById(totpAccountId);
    if (!accountMetadata || accountMetadata.ownerDiscordUserId !== principal.subjectId) {
      throw new ForbiddenError('Only the personal TOTP owner may reveal this code.');
    }

    const revealAuditBase = {
      eventFamily: 'TOTP_LIFECYCLE' as const,
      eventType: 'TOTP_PERSONAL_CODE_REVEAL' as const,
      surface: correlationStorage.getStore()?.surface ?? ('DOMAIN' as const),
      operation: 'totp.personal-code.reveal',
      capability: 'totp.code.read' as const,
      decisionCode: 'ALLOW' as const,
      reasonCode: decision.reasonCode,
      authoritySources: [...decision.authoritySources],
      targetType: 'TOTP_ACCOUNT' as const,
      targetId: accountMetadata.id,
      actorType: principal.type,
      principalId: principal.id,
      actorId: principal.subjectId,
      authKind: principal.authKind,
      payload: { totpAccountId: accountMetadata.id },
    };

    // Persist fail-closed authorized-reveal intent BEFORE decrypting custody data
    await this.audit.log({
      ...revealAuditBase,
      outcomeCode: 'QUEUED',
    });

    let code: string;
    try {
      const account = await this.deps.repositories.totp.findById(totpAccountId);
      if (
        !account ||
        account.ownerDiscordUserId !== principal.subjectId ||
        account.version !== accountMetadata.version
      ) {
        throw new ConflictError('TOTP account changed during authorization.');
      }
      code = generateTOTPCode(account);
    } catch (err) {
      try {
        await this.audit.log({
          ...revealAuditBase,
          outcomeCode: 'FAILURE',
        });
      } catch (auditErr) {
        logger.error('Failed to record TOTP_PERSONAL_CODE_REVEAL failure outcome', {
          totpAccountId,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      throw err;
    }

    await this.audit.log({
      ...revealAuditBase,
      outcomeCode: 'SUCCESS',
    });

    return code;
  }

  /**
   * Reveal recovery key if authorized.
   */
  async revealTOTPRecoveryKey(totpAccountId: string, principal: Principal): Promise<string> {
    const { repositories } = this.deps;

    // Check capability 'totp.recovery.read'
    const evalResult = await hasCapability(repositories, principal, 'totp.recovery.read', {
      totpAccountId,
    });

    if (!evalResult.allowed || evalResult.decisionCode !== 'ALLOW') {
      await this.audit.log({
        eventFamily: 'AUTHORIZATION',
        eventType: 'TOTP_REVEAL_DENIED',
        surface: correlationStorage.getStore()?.surface ?? 'DOMAIN',
        operation: 'totp.recovery.reveal',
        outcomeCode: 'DENIED',
        capability: 'totp.recovery.read',
        decisionCode: 'DENY',
        reasonCode: evalResult.reasonCode,
        authoritySources: evalResult.authoritySources,
        targetType: 'TOTP_ACCOUNT',
        targetId: totpAccountId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        payload: { reason: 'Personal TOTP owner required' },
      });
      throw new ForbiddenError(
        'Access denied. Only the personal owner of the TOTP account can view the recovery key.'
      );
    }

    const accountMetadata = await repositories.totp.findMetadataById(totpAccountId);
    if (!accountMetadata) {
      throw new ResourceNotFoundError('TOTP account not found.');
    }

    const revealAuditBase = {
      eventFamily: 'TOTP_LIFECYCLE' as const,
      eventType: 'TOTP_RECOVERY_REVEAL' as const,
      surface: correlationStorage.getStore()?.surface ?? ('DOMAIN' as const),
      operation: 'totp.recovery.reveal',
      capability: 'totp.recovery.read' as const,
      decisionCode: 'ALLOW' as const,
      reasonCode: evalResult.reasonCode,
      authoritySources: [...evalResult.authoritySources],
      targetType: 'TOTP_ACCOUNT' as const,
      targetId: totpAccountId,
      actorType: principal.type,
      principalId: principal.id,
      actorId: principal.subjectId,
      authKind: principal.authKind,
      payload: { totpAccountId },
    };

    // Persist fail-closed authorized-reveal intent BEFORE decrypting recovery material
    await this.audit.log({
      ...revealAuditBase,
      outcomeCode: 'QUEUED',
    });

    let recoveryKey: string;
    try {
      const account = await repositories.totp.findById(totpAccountId);
      if (!account) {
        throw new ResourceNotFoundError('TOTP account not found.');
      }
      if (!account.backupKey) {
        throw new ResourceNotFoundError('No recovery key/backup key configured for this account.');
      }
      recoveryKey = account.backupKey;
    } catch (err) {
      try {
        await this.audit.log({
          ...revealAuditBase,
          outcomeCode: 'FAILURE',
        });
      } catch (auditErr) {
        logger.error('Failed to record TOTP_RECOVERY_REVEAL failure outcome', {
          totpAccountId,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      throw err;
    }

    await this.audit.log({
      ...revealAuditBase,
      outcomeCode: 'SUCCESS',
    });

    return recoveryKey;
  }
}
