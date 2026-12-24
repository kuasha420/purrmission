import type {
  Resource,
  ResourceMetadata,
  Guardian,
  ApprovalRequest,
  ApprovalRequestMetadataProjection,
  CreateResourceInput,
  AddGuardianInput,
  CreateApprovalRequestInput,
  ApprovalStatus,
  TOTPAccount,
  ResourceField,
  CreateResourceFieldInput,
  AuditLog,
  CreateAuditLogInput,
  AuthSession,
  AuthSessionStatus,
  Project,
  Environment,
  CreateProjectInput,
  CreateEnvironmentInput,
  ProjectMember,
  CreateProjectMemberInput,
  ProjectMemberRole,
  TOTPAccountMetadata,
  ResourceFieldMetadata,
  Credential,
  CreateCredentialInput,
  ApprovalGrant,
  ApprovalGrantMetadataProjection,
  CreateApprovalGrantInput,
  CallbackDestination,
  CreateCallbackDestinationInput,
  CallbackDestinationStatus,
  CallbackDestinationMetadataProjection,
  TOTPLinkConsent,
  TOTPDelegationConsent,
  TOTPLinkEnvelope,
  OutboxEvent,
  CreateOutboxEventInput,
  WebOAuthAttempt,
  CreateWebOAuthAttemptInput,
  WebSession,
  CreateWebSessionInput,
  WebBearerToken,
  CreateWebBearerTokenInput,
} from './models.js';
import type { Prisma } from '@prisma/client';
import {
  ResourceRepository,
  GuardianRepository,
  ApprovalRequestRepository,
  TOTPRepository,
  ResourceFieldRepository,
  AuditRepository,
  AuthRepository,
  ProjectRepository,
  Repositories,
  CredentialRepository,
  ApprovalGrantRepository,
  CallbackDestinationRepository,
  OutboxRepository,
  WebSessionRepository,
} from './repositories.js';
import { containsAuditSubject, type AuditScope } from './audit.js';
import { DuplicateError } from './errors.js';
import crypto from 'node:crypto';

/**
 * In-memory implementation of ResourceRepository.
 * Useful for tests.
 */
export class InMemoryResourceRepository implements ResourceRepository {
  public resources: Map<string, Resource> = new Map();

  async create(input: CreateResourceInput): Promise<Resource> {
    const resource: Resource = {
      ...input,
      id: input.id ?? crypto.randomUUID(),
      version: input.version || crypto.randomUUID(),
      totpLinkVersion: input.totpLinkVersion || crypto.randomUUID(),
      createdAt: new Date(),
    };
    this.resources.set(resource.id, resource);
    return resource;
  }

  async findById(id: string): Promise<Resource | null> {
    return this.resources.get(id) ?? null;
  }

  async update(
    id: string,
    data: {
      name?: string;
      mode?: Resource['mode'];
      totpAccountId?: string | null;
      totpDelegationEnvelope?: TOTPLinkEnvelope | null;
      version?: string;
      totpLinkVersion?: string;
    }
  ): Promise<Resource> {
    const resource = this.resources.get(id);
    if (!resource) {
      throw new Error(`Resource not found: ${id}`);
    }
    const linkChanges = 'totpAccountId' in data || 'totpDelegationEnvelope' in data;
    const updated: Resource = {
      ...resource,
      name: data.name ?? resource.name,
      mode: data.mode ?? resource.mode,
      totpAccountId:
        data.totpAccountId === null ? undefined : (data.totpAccountId ?? resource.totpAccountId),
      totpDelegationEnvelope:
        data.totpDelegationEnvelope === null
          ? undefined
          : (data.totpDelegationEnvelope ?? resource.totpDelegationEnvelope),
      version: data.version || crypto.randomUUID(),
      totpLinkVersion:
        data.totpLinkVersion ?? (linkChanges ? crypto.randomUUID() : resource.totpLinkVersion),
    };
    this.resources.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void> {
    this.resources.delete(id);
  }

  async findMetadataById(id: string): Promise<ResourceMetadata | null> {
    const resource = this.resources.get(id);
    if (!resource) return null;
    const { name, mode, totpAccountId, version, totpLinkVersion, createdAt } = resource;
    return { id, name, mode, totpAccountId, version, totpLinkVersion, createdAt };
  }

  async findMetadataManyByIds(ids: string[]): Promise<ResourceMetadata[]> {
    return (await Promise.all(ids.map((id) => this.findMetadataById(id)))).filter(
      (resource) => resource !== null
    );
  }

  rotateVersion(id: string): void {
    const resource = this.resources.get(id);
    if (resource) {
      resource.version = crypto.randomUUID();
    }
  }
}

/**
 * In-memory implementation of GuardianRepository.
 * Useful for tests.
 */
export class InMemoryGuardianRepository implements GuardianRepository {
  private guardians: Map<string, Guardian> = new Map();

  constructor(private resources?: InMemoryResourceRepository) {}

  async add(input: AddGuardianInput): Promise<Guardian> {
    const guardian: Guardian = {
      ...input,
      id: input.id ?? crypto.randomUUID(),
      createdAt: new Date(),
    };
    this.guardians.set(guardian.id, guardian);
    this.resources?.rotateVersion(input.resourceId);
    return guardian;
  }

  async findByResourceId(resourceId: string): Promise<Guardian[]> {
    const result: Guardian[] = [];
    for (const guardian of this.guardians.values()) {
      if (guardian.resourceId === resourceId) {
        result.push(guardian);
      }
    }
    return result;
  }

  async list(resourceId: string): Promise<Guardian[]> {
    return this.findByResourceId(resourceId);
  }

  async findByResourceAndUser(resourceId: string, discordUserId: string): Promise<Guardian | null> {
    for (const guardian of this.guardians.values()) {
      if (guardian.resourceId === resourceId && guardian.discordUserId === discordUserId) {
        return guardian;
      }
    }
    return null;
  }

  async findByUserId(discordUserId: string): Promise<Guardian[]> {
    return Array.from(this.guardians.values()).filter((g) => g.discordUserId === discordUserId);
  }

  async remove(resourceId: string, discordUserId: string): Promise<void> {
    for (const [id, guardian] of this.guardians.entries()) {
      if (guardian.resourceId === resourceId && guardian.discordUserId === discordUserId) {
        this.guardians.delete(id);
      }
    }
    this.resources?.rotateVersion(resourceId);
  }

  async reconcileLinkedOwnerMirrors(resourceId: string, newOwnerId: string): Promise<number> {
    let removed = 0;
    for (const [id, guardian] of this.guardians.entries()) {
      if (
        guardian.resourceId === resourceId &&
        (guardian.role === 'OWNER' || guardian.discordUserId === newOwnerId)
      ) {
        this.guardians.delete(id);
        removed++;
      }
    }
    this.resources?.rotateVersion(resourceId);
    return removed;
  }
}

/**
 * In-memory implementation of ApprovalRequestRepository.
 * Useful for tests.
 */
export class InMemoryApprovalRequestRepository implements ApprovalRequestRepository {
  private requests: Map<string, ApprovalRequest> = new Map();

  async create(input: CreateApprovalRequestInput): Promise<ApprovalRequest> {
    if (input.idempotencyKey) {
      for (const existing of this.requests.values()) {
        if (
          existing.requesterId === input.requesterId &&
          existing.idempotencyKey === input.idempotencyKey
        ) {
          throw new DuplicateError(
            `Unique constraint violation: (requesterId, idempotencyKey) already exists: (${input.requesterId}, ${input.idempotencyKey})`
          );
        }
      }
    }

    const request: ApprovalRequest = {
      ...input,
      id: input.id ?? crypto.randomUUID(),
      projectId: input.projectId ?? null,
      environmentId: input.environmentId ?? null,
      targetType: input.targetType ?? 'RESOURCE',
      targetId: input.targetId ?? null,
      targetKey: input.targetKey ?? null,
      canonicalKeySet: input.canonicalKeySet ?? null,
      canonicalKeyDigest: input.canonicalKeyDigest ?? null,
      reason: input.reason ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      payloadDigest: input.payloadDigest ?? null,
      deliveryState: input.deliveryState ?? 'PENDING',
      createdAt: input.createdAt ?? new Date(),
    };
    this.requests.set(request.id, request);
    return request;
  }

  async transitionDecision(
    id: string,
    status: 'APPROVED' | 'DENIED',
    resolvedBy: string,
    resolvedByType = 'DISCORD_USER'
  ): Promise<boolean> {
    const request = this.requests.get(id);
    if (!request || request.status !== 'PENDING' || request.expiresAt <= new Date()) {
      return false;
    }
    request.status = status;
    request.resolvedBy = resolvedBy;
    request.resolvedByType = resolvedByType;
    request.resolvedAt = new Date();
    return true;
  }

  async cancel(id: string, requesterId: string): Promise<boolean> {
    const request = this.requests.get(id);
    if (
      !request ||
      request.requesterId !== requesterId ||
      request.status !== 'PENDING' ||
      request.expiresAt <= new Date()
    ) {
      return false;
    }
    request.status = 'CANCELLED';
    request.cancelledBy = requesterId;
    request.cancelledAt = new Date();
    return true;
  }

  async expire(id: string): Promise<boolean> {
    const request = this.requests.get(id);
    if (!request || request.status !== 'PENDING') {
      return false;
    }
    request.status = 'EXPIRED';
    return true;
  }

  async updateStatus(id: string, status: ApprovalStatus, resolvedBy?: string): Promise<void> {
    const request = this.requests.get(id);
    if (request) {
      request.status = status;
      if (resolvedBy) {
        request.resolvedBy = resolvedBy;
        request.resolvedAt = new Date();
      }
    }
  }

  async updateDeliveryReference(id: string, messageId: string, channelId: string): Promise<void> {
    const request = this.requests.get(id);
    if (request) {
      this.requests.set(id, {
        ...request,
        discordMessageId: messageId,
        discordChannelId: channelId,
      });
    }
  }

  async findById(id: string): Promise<ApprovalRequest | null> {
    return this.requests.get(id) ?? null;
  }

  async findByIdempotencyKey(
    requesterId: string,
    idempotencyKey: string
  ): Promise<ApprovalRequest | null> {
    const matches = Array.from(this.requests.values()).filter(
      (req) => req.requesterId === requesterId && req.idempotencyKey === idempotencyKey
    );
    if (matches.length === 0) return null;
    matches.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return matches[0];
  }

  async findPendingByResourceId(resourceId: string): Promise<ApprovalRequest[]> {
    const result: ApprovalRequest[] = [];
    for (const request of this.requests.values()) {
      if (request.resourceId === resourceId && request.status === 'PENDING') {
        result.push(request);
      }
    }
    return result;
  }

  async findByResourceId(resourceId: string): Promise<ApprovalRequest[]> {
    return Array.from(this.requests.values()).filter((r) => r.resourceId === resourceId);
  }

  async findByRequesterId(requesterId: string): Promise<ApprovalRequest[]> {
    return Array.from(this.requests.values()).filter(
      (request) => request.requesterId === requesterId
    );
  }

  private metadata(request: ApprovalRequest): ApprovalRequestMetadataProjection {
    const {
      id,
      resourceId,
      projectId,
      environmentId,
      status,
      requesterId,
      requesterType,
      authKind,
      authFamily,
      audience,
      action,
      targetType,
      targetId,
      targetKey,
      canonicalKeySet,
      canonicalKeyDigest,
      targetVersion,
      policyVersion,
      createdAt,
      expiresAt,
    } = request;
    return {
      id,
      resourceId,
      projectId,
      environmentId,
      status,
      requesterId,
      requesterType,
      authKind,
      authFamily,
      audience,
      action,
      targetType,
      targetId,
      targetKey,
      canonicalKeySet: canonicalKeySet ? [...canonicalKeySet] : null,
      canonicalKeyDigest,
      targetVersion,
      policyVersion,
      createdAt,
      expiresAt,
    };
  }

  async findMetadataById(id: string): Promise<ApprovalRequestMetadataProjection | null> {
    const request = this.requests.get(id);
    return request ? this.metadata(request) : null;
  }

  async findMetadataByRequesterId(
    requesterId: string
  ): Promise<ApprovalRequestMetadataProjection[]> {
    return Array.from(this.requests.values())
      .filter((request) => request.requesterId === requesterId)
      .map((request) => this.metadata(request));
  }

  async findMetadataByResourceId(resourceId: string): Promise<ApprovalRequestMetadataProjection[]> {
    return Array.from(this.requests.values())
      .filter((request) => request.resourceId === resourceId)
      .map((request) => this.metadata(request));
  }

  async findActiveByRequester(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null
  ): Promise<ApprovalRequest | null> {
    const now = new Date();
    return (
      Array.from(this.requests.values()).find(
        (request) =>
          request.resourceId === resourceId &&
          request.requesterId === requesterId &&
          request.action === action &&
          request.targetKey === targetKey &&
          ['PENDING', 'APPROVED'].includes(request.status) &&
          request.expiresAt > now
      ) || null
    );
  }

  async findPending(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null
  ): Promise<ApprovalRequest | null> {
    const now = new Date();
    return (
      Array.from(this.requests.values()).find(
        (request) =>
          request.resourceId === resourceId &&
          request.requesterId === requesterId &&
          request.action === action &&
          request.targetKey === targetKey &&
          request.status === 'PENDING' &&
          request.expiresAt > now
      ) || null
    );
  }

  async findPendingSignature(
    resourceId: string,
    requesterId: string,
    action: string,
    authFamily: string,
    audience: string,
    canonicalKeyDigest: string | null,
    targetKey: string | null
  ): Promise<ApprovalRequest | null> {
    const now = new Date();
    return (
      Array.from(this.requests.values()).find((request) => {
        if (
          request.resourceId !== resourceId ||
          request.requesterId !== requesterId ||
          request.action !== action ||
          request.authFamily !== authFamily ||
          request.audience !== audience ||
          request.status !== 'PENDING' ||
          request.expiresAt <= now
        ) {
          return false;
        }
        if (canonicalKeyDigest !== null) {
          return request.canonicalKeyDigest === canonicalKeyDigest;
        }
        return request.targetKey === targetKey;
      }) || null
    );
  }

  async expireRequests(): Promise<number> {
    const now = new Date();
    let count = 0;
    for (const request of this.requests.values()) {
      if (request.status === 'PENDING' && request.expiresAt < now) {
        request.status = 'EXPIRED';
        count++;
      }
    }
    return count;
  }
}

/**
 * In-memory implementation of TOTPRepository.
 * Useful for tests.
 */
export class InMemoryTOTPRepository implements TOTPRepository {
  private accounts: Map<string, TOTPAccount> = new Map();
  public linkConsents: Map<string, TOTPLinkConsent> = new Map();
  public delegationConsents: Map<string, TOTPDelegationConsent> = new Map();

  constructor(private resources?: InMemoryResourceRepository) {}

  async create(
    account: Omit<TOTPAccount, 'id' | 'createdAt' | 'updatedAt' | 'version'>
  ): Promise<TOTPAccount> {
    for (const existing of this.accounts.values()) {
      if (
        existing.ownerDiscordUserId === account.ownerDiscordUserId &&
        existing.accountName === account.accountName
      ) {
        throw new DuplicateError(`TOTP account "${account.accountName}" already exists.`);
      }
    }
    const newAccount: TOTPAccount = {
      ...account,
      id: crypto.randomUUID(),
      backupKey: account.backupKey ?? undefined,
      version: crypto.randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.accounts.set(newAccount.id, newAccount);
    return newAccount;
  }

  async update(account: TOTPAccount): Promise<TOTPAccount> {
    const existing = this.accounts.get(account.id);
    if (!existing) {
      throw new Error(`TOTPAccount with ID ${account.id} not found`);
    }
    const updated: TOTPAccount = {
      ...account,
      backupKey: account.backupKey,
      version: crypto.randomUUID(),
      updatedAt: new Date(),
    };
    this.accounts.set(updated.id, updated);
    if (this.resources) {
      for (const res of this.resources.resources.values()) {
        if (res.totpAccountId === account.id) {
          this.resources.rotateVersion(res.id);
        }
      }
    }
    return updated;
  }

  async updateMetadata(
    id: string,
    data: { accountName?: string; issuer?: string | null }
  ): Promise<TOTPAccountMetadata> {
    const existing = this.accounts.get(id);
    if (!existing) throw new Error(`TOTP account not found: ${id}`);
    if (data.accountName !== undefined && data.accountName !== existing.accountName) {
      for (const candidate of this.accounts.values()) {
        if (
          candidate.id !== id &&
          candidate.ownerDiscordUserId === existing.ownerDiscordUserId &&
          candidate.accountName === data.accountName
        ) {
          throw new DuplicateError(`TOTP account "${data.accountName}" already exists.`);
        }
      }
    }
    const updated: TOTPAccount = {
      ...existing,
      accountName: data.accountName ?? existing.accountName,
      issuer: data.issuer === null ? undefined : (data.issuer ?? existing.issuer),
      version: crypto.randomUUID(),
      updatedAt: new Date(),
    };
    this.accounts.set(id, updated);
    if (this.resources) {
      for (const res of this.resources.resources.values()) {
        if (res.totpAccountId === id) {
          this.resources.rotateVersion(res.id);
        }
      }
    }
    return {
      id: updated.id,
      ownerDiscordUserId: updated.ownerDiscordUserId,
      accountName: updated.accountName,
      issuer: updated.issuer ?? null,
      version: updated.version,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async updateBackupKey(id: string, backupKey: string): Promise<TOTPAccountMetadata> {
    const account = this.accounts.get(id);
    if (!account) throw new Error(`TOTP account not found: ${id}`);
    const updated = { ...account, backupKey, version: crypto.randomUUID(), updatedAt: new Date() };
    this.accounts.set(id, updated);
    return {
      id: updated.id,
      ownerDiscordUserId: updated.ownerDiscordUserId,
      accountName: updated.accountName,
      issuer: updated.issuer,
      version: updated.version,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async deleteById(id: string): Promise<void> {
    this.accounts.delete(id);
    if (this.resources) {
      for (const res of this.resources.resources.values()) {
        if (res.totpAccountId === id) {
          res.totpAccountId = undefined;
          this.resources.rotateVersion(res.id);
        }
      }
    }
  }

  async findById(id: string): Promise<TOTPAccount | null> {
    return this.accounts.get(id) ?? null;
  }

  async findByOwnerDiscordUserId(ownerDiscordUserId: string): Promise<TOTPAccount[]> {
    const results: TOTPAccount[] = [];
    for (const account of this.accounts.values()) {
      if (account.ownerDiscordUserId === ownerDiscordUserId) {
        results.push(account);
      }
    }
    return results;
  }

  async findByOwnerAndName(
    ownerDiscordUserId: string,
    accountName: string
  ): Promise<TOTPAccount | null> {
    for (const account of this.accounts.values()) {
      if (
        account.ownerDiscordUserId === ownerDiscordUserId &&
        account.accountName === accountName
      ) {
        return account;
      }
    }
    return null;
  }

  async findMetadataById(id: string): Promise<TOTPAccountMetadata | null> {
    const account = this.accounts.get(id);
    if (!account) return null;
    return {
      id: account.id,
      ownerDiscordUserId: account.ownerDiscordUserId,
      accountName: account.accountName,
      issuer: account.issuer,
      version: account.version,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  }

  async findMetadataByOwnerDiscordUserId(
    ownerDiscordUserId: string
  ): Promise<TOTPAccountMetadata[]> {
    return Array.from(this.accounts.values())
      .filter((a) => a.ownerDiscordUserId === ownerDiscordUserId)
      .map((a) => ({
        id: a.id,
        ownerDiscordUserId: a.ownerDiscordUserId,
        accountName: a.accountName,
        issuer: a.issuer,
        version: a.version,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }));
  }

  async findMetadataByOwnerAndName(
    ownerDiscordUserId: string,
    accountName: string
  ): Promise<TOTPAccountMetadata | null> {
    const account = Array.from(this.accounts.values()).find(
      (candidate) =>
        candidate.ownerDiscordUserId === ownerDiscordUserId && candidate.accountName === accountName
    );
    return account
      ? {
          id: account.id,
          ownerDiscordUserId: account.ownerDiscordUserId,
          accountName: account.accountName,
          issuer: account.issuer,
          version: account.version,
          createdAt: account.createdAt,
          updatedAt: account.updatedAt,
        }
      : null;
  }

  async createLinkConsent(
    input: Omit<TOTPLinkConsent, 'id' | 'createdAt' | 'usedAt'>
  ): Promise<TOTPLinkConsent> {
    const consent: TOTPLinkConsent = {
      ...input,
      id: crypto.randomUUID(),
      usedAt: null,
      createdAt: new Date(),
    };
    this.linkConsents.set(consent.id, consent);
    return consent;
  }

  async findLinkConsentById(id: string): Promise<TOTPLinkConsent | null> {
    return this.linkConsents.get(id) ?? null;
  }

  async useLinkConsent(id: string): Promise<boolean> {
    const found = this.linkConsents.get(id);
    if (found && found.usedAt === null && found.expiresAt > new Date()) {
      found.usedAt = new Date();
      return true;
    }
    return false;
  }

  async createDelegationConsent(
    input: Omit<TOTPDelegationConsent, 'id' | 'createdAt' | 'usedAt'>
  ): Promise<TOTPDelegationConsent> {
    const consent: TOTPDelegationConsent = {
      ...input,
      id: crypto.randomUUID(),
      usedAt: null,
      createdAt: new Date(),
    };
    this.delegationConsents.set(consent.id, consent);
    return consent;
  }

  async findDelegationConsentById(id: string): Promise<TOTPDelegationConsent | null> {
    return this.delegationConsents.get(id) ?? null;
  }

  async consumeDelegationConsent(
    expected: Parameters<TOTPRepository['consumeDelegationConsent']>[0]
  ): Promise<boolean> {
    const found = this.delegationConsents.get(expected.id);
    if (
      found &&
      found.usedAt === null &&
      found.expiresAt > new Date() &&
      found.resourceId === expected.resourceId &&
      found.totpAccountId === expected.totpAccountId &&
      found.operation === expected.operation &&
      found.requesterId === expected.requesterId &&
      found.ownerDiscordUserId === expected.ownerDiscordUserId &&
      found.authFamily === expected.authFamily &&
      found.audience === expected.audience &&
      found.accountVersion === expected.accountVersion &&
      found.linkVersion === expected.linkVersion &&
      found.maxGrantExpiresAt >= expected.grantExpiresAt
    ) {
      found.usedAt = new Date();
      return true;
    }
    return false;
  }

  async pruneExpiredConsents(
    now: Date = new Date()
  ): Promise<{ linkConsents: number; delegationConsents: number }> {
    let linkConsents = 0;
    for (const [id, consent] of this.linkConsents.entries()) {
      if (consent.expiresAt < now) {
        this.linkConsents.delete(id);
        linkConsents++;
      }
    }
    let delegationConsents = 0;
    for (const [id, consent] of this.delegationConsents.entries()) {
      if (consent.expiresAt < now) {
        this.delegationConsents.delete(id);
        delegationConsents++;
      }
    }
    return { linkConsents, delegationConsents };
  }
}

/**
 * In-memory implementation of ResourceFieldRepository.
 * Useful for tests.
 */
export class InMemoryResourceFieldRepository implements ResourceFieldRepository {
  private fields: Map<string, ResourceField> = new Map();

  constructor(private resources?: InMemoryResourceRepository) {}

  async create(input: CreateResourceFieldInput): Promise<ResourceField> {
    const field: ResourceField = {
      ...input,
      id: crypto.randomUUID(),
      version: crypto.randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.fields.set(field.id, field);
    this.resources?.rotateVersion(input.resourceId);
    return field;
  }

  async findById(id: string): Promise<ResourceField | null> {
    return this.fields.get(id) ?? null;
  }

  async findByResourceId(resourceId: string): Promise<ResourceField[]> {
    const result: ResourceField[] = [];
    for (const field of this.fields.values()) {
      if (field.resourceId === resourceId) {
        result.push(field);
      }
    }
    return result;
  }

  async findByResourceAndName(resourceId: string, name: string): Promise<ResourceField | null> {
    for (const field of this.fields.values()) {
      if (field.resourceId === resourceId && field.name === name) {
        return field;
      }
    }
    return null;
  }

  async update(id: string, value: string): Promise<ResourceField> {
    const field = this.fields.get(id);
    if (!field) {
      throw new Error(`ResourceField not found: ${id}`);
    }
    const updated: ResourceField = {
      ...field,
      value,
      version: crypto.randomUUID(),
      updatedAt: new Date(),
    };
    this.fields.set(id, updated);
    this.resources?.rotateVersion(field.resourceId);
    return updated;
  }

  async delete(id: string): Promise<void> {
    const field = this.fields.get(id);
    if (field) {
      this.fields.delete(id);
      this.resources?.rotateVersion(field.resourceId);
    }
  }

  async findMetadataByResourceId(resourceId: string): Promise<ResourceFieldMetadata[]> {
    return Array.from(this.fields.values())
      .filter((f) => f.resourceId === resourceId)
      .map((f) => ({
        id: f.id,
        resourceId: f.resourceId,
        name: f.name,
        version: f.version,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
      }));
  }

  async findMetadataByResourceAndName(
    resourceId: string,
    name: string
  ): Promise<ResourceFieldMetadata | null> {
    const field = Array.from(this.fields.values()).find(
      (f) => f.resourceId === resourceId && f.name === name
    );
    if (!field) return null;
    return {
      id: field.id,
      resourceId: field.resourceId,
      name: field.name,
      version: field.version,
      createdAt: field.createdAt,
      updatedAt: field.updatedAt,
    };
  }
}

/**
 * In-memory implementation of AuditRepository.
 * Useful for tests.
 */
export class InMemoryAuditRepository implements AuditRepository {
  private logs: AuditLog[] = [];
  private checkpoints: import('./models.js').AuditCheckpoint[] = [];

  constructor(private readonly projects?: ProjectRepository) {}

  async create(input: CreateAuditLogInput, _tx?: Prisma.TransactionClient): Promise<AuditLog> {
    const log: AuditLog = {
      ...input,
    };
    this.logs.push(log);
    return log;
  }

  async replace(event: AuditLog, _tx?: Prisma.TransactionClient): Promise<AuditLog> {
    const index = this.logs.findIndex(({ id }) => id === event.id);
    if (index < 0) throw new Error('audit event not found');
    this.logs[index] = event;
    return event;
  }

  async findByScope(scope: AuditScope): Promise<AuditLog[]> {
    const projectEnvironments =
      scope.type === 'PROJECT' && this.projects
        ? await this.projects.listEnvironments(scope.id)
        : [];
    const environmentIds = new Set(projectEnvironments.map(({ id }) => id));
    const resourceIds = new Set(
      projectEnvironments.flatMap(({ resourceId }) =>
        resourceId === undefined ? [] : [resourceId]
      )
    );
    return this.logs.filter((log) => {
      if (scope.type === 'PROJECT') {
        return (
          log.projectId === scope.id ||
          (log.environmentId !== null &&
            log.environmentId !== undefined &&
            environmentIds.has(log.environmentId)) ||
          (log.resourceId !== null &&
            log.resourceId !== undefined &&
            resourceIds.has(log.resourceId))
        );
      }
      if (scope.type === 'RESOURCE') return log.resourceId === scope.id;
      if (scope.type === 'REQUEST') return log.requestId === scope.id;
      return containsAuditSubject(
        {
          targetId: log.targetId,
          principalId: log.principalId,
          actorId: log.actorId,
          resolverId: log.resolverId,
          payload: log.payload,
        },
        scope.id
      );
    });
  }

  async findThrough(through: Date): Promise<AuditLog[]> {
    return this.logs
      .filter(({ createdAt }) => createdAt <= through)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  }

  async createCheckpoint(checkpoint: import('./models.js').AuditCheckpoint) {
    if (this.checkpoints.some(({ id }) => id === checkpoint.id))
      throw new Error('checkpoint conflict');
    this.checkpoints.push(checkpoint);
    return checkpoint;
  }

  async findLatestCheckpoint() {
    return (
      [...this.checkpoints].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null
    );
  }

  async deleteRetainedBefore(cutoff: Date): Promise<number> {
    const before = this.logs.length;
    this.logs = this.logs.filter(
      (event) => event.createdAt >= cutoff || event.retentionClass === 'SECURITY'
    );
    return before - this.logs.length;
  }

  async countRetainedBefore(cutoff: Date): Promise<number> {
    return this.logs.filter(
      (event) =>
        event.createdAt < cutoff && ['OPERATIONAL', 'PRIVACY'].includes(event.retentionClass)
    ).length;
  }

  async countSinceCheckpoint(
    throughCreatedAt: Date | null,
    throughId: string | null
  ): Promise<number> {
    if (!throughCreatedAt) return this.logs.length;
    return this.logs.filter(
      ({ createdAt, id }) =>
        createdAt > throughCreatedAt ||
        (createdAt.getTime() === throughCreatedAt.getTime() && throughId !== null && id > throughId)
    ).length;
  }
}

/**
 * In-memory implementation of OutboxRepository.
 * Useful for tests.
 */
export class InMemoryOutboxRepository implements OutboxRepository {
  private events: OutboxEvent[] = [];

  async create(
    input: CreateOutboxEventInput,
    _tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent> {
    const event: OutboxEvent = {
      id: input.id,
      schemaVersion: input.schemaVersion,
      eventType: input.eventType,
      resourceId: input.resourceId ?? null,
      requestId: input.requestId ?? null,
      destinationId: input.destinationId ?? null,
      recipientId: input.recipientId ?? null,
      deliveryId: input.deliveryId ?? null,
      correlationId: input.correlationId,
      causationId: input.causationId ?? null,
      integrityKeyId: input.integrityKeyId,
      integrityHash: input.integrityHash,
      payload: input.payload,
      status: input.status ?? 'PENDING',
      attempts: input.attempts ?? 0,
      lastErrorCode: null,
      claimedAt: input.claimedAt ?? null,
      claimExpiresAt: input.claimExpiresAt ?? null,
      claimedBy: input.claimedBy ?? null,
      nextRetryAt: input.nextRetryAt ?? null,
      createdAt: input.createdAt,
      updatedAt: new Date(),
    };
    this.events.push(event);
    return event;
  }

  async findById(id: string, _tx?: Prisma.TransactionClient): Promise<OutboxEvent | null> {
    const found = this.events.find((e) => e.id === id);
    return found ? { ...found } : null;
  }

  async findByDeliveryId(
    deliveryId: string,
    _tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent | null> {
    const found = this.events.find((e) => e.deliveryId === deliveryId);
    return found ? { ...found } : null;
  }

  async findPending(limit = 100): Promise<OutboxEvent[]> {
    const now = new Date();
    return this.events
      .filter((e) => {
        const isEligibleStatus =
          e.status === 'PENDING' ||
          (e.status === 'DELIVERY_IN_PROGRESS' &&
            e.claimExpiresAt !== null &&
            e.claimExpiresAt !== undefined &&
            e.claimExpiresAt < now);
        const isRetryReady = !e.nextRetryAt || e.nextRetryAt <= now;
        return isEligibleStatus && isRetryReady;
      })
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  async claimEvents(
    workerId: string,
    limit: number,
    leaseDurationMs: number,
    _tx?: Prisma.TransactionClient
  ): Promise<OutboxEvent[]> {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const claimed: OutboxEvent[] = [];

    for (const event of this.events) {
      if (claimed.length >= limit) break;
      const isEligibleStatus =
        event.status === 'PENDING' ||
        (event.status === 'DELIVERY_IN_PROGRESS' &&
          event.claimExpiresAt !== null &&
          event.claimExpiresAt !== undefined &&
          event.claimExpiresAt < now);
      const isRetryReady = !event.nextRetryAt || event.nextRetryAt <= now;

      if (isEligibleStatus && isRetryReady) {
        event.status = 'DELIVERY_IN_PROGRESS';
        event.claimedBy = workerId;
        event.claimedAt = now;
        event.claimExpiresAt = leaseExpiresAt;
        event.updatedAt = now;
        claimed.push({ ...event });
      }
    }
    return claimed;
  }

  async releaseClaim(
    id: string,
    nextRetryAt?: Date,
    lastErrorCode?: string,
    attempts?: number,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const event = this.events.find((e) => e.id === id);
    if (event) {
      event.status = 'PENDING';
      event.claimedBy = null;
      event.claimedAt = null;
      event.claimExpiresAt = null;
      event.nextRetryAt = nextRetryAt ?? null;
      event.lastErrorCode = lastErrorCode ?? null;
      if (attempts !== undefined) event.attempts = attempts;
      event.updatedAt = new Date();
    }
  }

  async markProcessed(
    id: string,
    attempts?: number,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const event = this.events.find((e) => e.id === id);
    if (event) {
      event.status = 'PROCESSED';
      event.claimedBy = null;
      event.claimedAt = null;
      event.claimExpiresAt = null;
      event.nextRetryAt = null;
      event.lastErrorCode = null;
      if (attempts !== undefined) event.attempts = attempts;
      event.updatedAt = new Date();
    }
  }

  async markFailed(
    id: string,
    lastErrorCode: string,
    attempts?: number,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const event = this.events.find((e) => e.id === id);
    if (event) {
      event.status = 'FAILED';
      event.lastErrorCode = lastErrorCode;
      event.claimedBy = null;
      event.claimedAt = null;
      event.claimExpiresAt = null;
      event.nextRetryAt = null;
      if (attempts !== undefined) event.attempts = attempts;
      event.updatedAt = new Date();
    }
  }

  async updateStatus(
    id: string,
    status: 'PENDING' | 'DELIVERY_IN_PROGRESS' | 'DELIVERED_PENDING_AUDIT' | 'PROCESSED' | 'FAILED',
    attempts: number,
    lastErrorCode?: string,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const event = this.events.find((e) => e.id === id);
    if (event) {
      event.status = status;
      event.attempts = attempts;
      event.lastErrorCode = lastErrorCode ?? null;
      event.updatedAt = new Date();
    }
  }

  async pruneTerminalEvents(
    options: { now?: Date; retentionMs?: number } = {},
    _tx?: Prisma.TransactionClient
  ): Promise<number> {
    const now = options.now ?? new Date();
    const retentionMs = options.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
    const cutoff = new Date(now.getTime() - retentionMs);
    const before = this.events.length;
    this.events = this.events.filter(
      (event) =>
        !((event.status === 'PROCESSED' || event.status === 'FAILED') && event.updatedAt < cutoff)
    );
    return before - this.events.length;
  }
}

/**
 * In-memory implementation of AuthRepository.
 * Useful for tests.
 */
export class InMemoryAuthRepository implements AuthRepository {
  private sessions: Map<string, AuthSession> = new Map();

  async createSession(input: {
    deviceCode: string;
    userCode: string;
    expiresAt: Date;
  }): Promise<AuthSession> {
    const session: AuthSession = {
      id: crypto.randomUUID(),
      deviceCode: input.deviceCode,
      userCode: input.userCode,
      status: 'PENDING',
      approvalAttempts: 0,
      pollAttempts: 0,
      approvedAt: null,
      consumedAt: null,
      expiresAt: input.expiresAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async findSessionByDeviceCode(deviceCode: string): Promise<AuthSession | null> {
    for (const session of this.sessions.values()) {
      if (session.deviceCode === deviceCode) {
        return session;
      }
    }
    return null;
  }

  async findSessionByUserCode(userCode: string): Promise<AuthSession | null> {
    for (const session of this.sessions.values()) {
      if (session.userCode === userCode) {
        return session;
      }
    }
    return null;
  }

  async updateSessionStatus(id: string, status: AuthSessionStatus, userId?: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.status = status;
      if (status === 'APPROVED' && !userId) {
        throw new Error('userId is required for APPROVED status');
      }
      if (userId) {
        session.userId = userId;
      }
      if (status === 'APPROVED') session.approvedAt = new Date();
      if (status === 'CONSUMED') session.consumedAt = new Date();
      session.updatedAt = new Date();
    }
  }

  async transitionSessionStatus(
    id: string,
    fromStatus: AuthSessionStatus,
    toStatus: AuthSessionStatus,
    userId?: string
  ): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session || session.status !== fromStatus) {
      return false;
    }
    session.status = toStatus;
    if (userId !== undefined) {
      session.userId = userId;
    }
    if (toStatus === 'APPROVED') session.approvedAt = new Date();
    if (toStatus === 'CONSUMED') session.consumedAt = new Date();
    session.updatedAt = new Date();
    return true;
  }

  async incrementSessionAttempts(
    id: string,
    kind: 'APPROVAL' | 'POLL',
    maximum: number
  ): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    const field = kind === 'APPROVAL' ? 'approvalAttempts' : 'pollAttempts';
    if (session[field] >= maximum) return false;
    session[field] += 1;
    session.updatedAt = new Date();
    return true;
  }

  async deleteExpiredSessions(): Promise<number> {
    let count = 0;
    const now = new Date();
    for (const [id, session] of this.sessions.entries()) {
      if (
        session.status === 'EXPIRED' ||
        session.status === 'CONSUMED' ||
        session.expiresAt < now
      ) {
        this.sessions.delete(id);
        count++;
      }
    }
    return count;
  }
}

export class InMemoryProjectRepository implements ProjectRepository {
  public projects: Map<string, Project> = new Map();
  public environments: Map<string, Environment> = new Map();
  public members: Map<string, ProjectMember> = new Map();

  async createProject(input: CreateProjectInput): Promise<Project> {
    const project: Project = {
      id: crypto.randomUUID(),
      name: input.name,
      description: input.description ?? null,
      ownerId: input.ownerId,
      policyVersion: crypto.randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.projects.set(project.id, project);
    return project;
  }

  async findById(id: string): Promise<Project | null> {
    return this.projects.get(id) ?? null;
  }

  async updateProject(
    id: string,
    data: { name?: string; description?: string | null }
  ): Promise<Project> {
    const existing = this.projects.get(id);
    if (!existing) throw new Error(`Project not found: ${id}`);
    const updated: Project = {
      ...existing,
      name: data.name ?? existing.name,
      description: data.description !== undefined ? data.description : existing.description,
      updatedAt: new Date(),
    };
    this.projects.set(id, updated);
    return updated;
  }

  async deleteProject(id: string): Promise<void> {
    this.projects.delete(id);
    for (const [envId, env] of this.environments.entries()) {
      if (env.projectId === id) {
        this.environments.delete(envId);
      }
    }
    for (const [key, member] of this.members.entries()) {
      if (member.projectId === id) {
        this.members.delete(key);
      }
    }
  }

  async transferProject(id: string, newOwnerId: string): Promise<Project> {
    const existing = this.projects.get(id);
    if (!existing) throw new Error(`Project not found: ${id}`);
    this.members.delete(`${id}::${newOwnerId}`);
    const updated: Project = {
      ...existing,
      ownerId: newOwnerId,
      policyVersion: crypto.randomUUID(),
      updatedAt: new Date(),
    };
    this.projects.set(id, updated);
    return updated;
  }

  async updateMemberRole(
    projectId: string,
    userId: string,
    role: ProjectMemberRole
  ): Promise<ProjectMember | null> {
    const key = `${projectId}::${userId}`;
    const existing = this.members.get(key);
    if (!existing) return null;
    const updated: ProjectMember = {
      ...existing,
      role,
      updatedAt: new Date(),
    };
    this.members.set(key, updated);
    const p = this.projects.get(projectId);
    if (p) {
      p.policyVersion = crypto.randomUUID();
    }
    return updated;
  }

  async updateEnvironment(
    projectId: string,
    envId: string,
    data: { name?: string; slug?: string }
  ): Promise<Environment> {
    const existing = this.environments.get(envId);
    if (!existing || existing.projectId !== projectId) {
      throw new Error(`Environment not found: ${envId}`);
    }
    if (data.slug !== undefined && data.slug !== existing.slug) {
      const conflict = await this.findEnvironment(projectId, data.slug);
      if (conflict && conflict.id !== envId) {
        throw new DuplicateError(
          `Environment with slug "${data.slug}" already exists in this project.`
        );
      }
    }
    const updated: Environment = {
      ...existing,
      name: data.name ?? existing.name,
      slug: data.slug ?? existing.slug,
      updatedAt: new Date(),
    };
    this.environments.set(envId, updated);
    return updated;
  }

  async deleteEnvironment(projectId: string, envId: string): Promise<void> {
    const existing = this.environments.get(envId);
    if (existing && existing.projectId === projectId) {
      this.environments.delete(envId);
    }
  }

  async listProjectsByOwner(ownerId: string): Promise<Project[]> {
    return Array.from(this.projects.values()).filter((p) => p.ownerId === ownerId);
  }

  async getEnvironmentById(projectId: string, envId: string): Promise<Environment | null> {
    return (
      Array.from(this.environments.values()).find(
        (e) => e.projectId === projectId && e.id === envId
      ) || null
    );
  }

  async addMember(input: CreateProjectMemberInput): Promise<ProjectMember> {
    const member: ProjectMember = {
      id: 'mock-member-' + Date.now(),
      projectId: input.projectId,
      userId: input.userId,
      role: input.role || 'READER',
      addedBy: input.addedBy,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.members.set(`${input.projectId}::${input.userId}`, member);
    const p = this.projects.get(input.projectId);
    if (p) {
      p.policyVersion = crypto.randomUUID();
    }
    return member;
  }

  async removeMember(projectId: string, userId: string): Promise<void> {
    this.members.delete(`${projectId}::${userId}`);
    const p = this.projects.get(projectId);
    if (p) {
      p.policyVersion = crypto.randomUUID();
    }
  }

  async getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    const member = this.members.get(`${projectId}::${userId}`);
    return member?.role ?? null;
  }

  async listMembers(projectId: string): Promise<ProjectMember[]> {
    return Array.from(this.members.values()).filter((m) => m.projectId === projectId);
  }

  async createEnvironment(
    input: CreateEnvironmentInput,
    _tx?: Prisma.TransactionClient
  ): Promise<Environment> {
    // Check uniqueness of slug within project for safety, though mock
    const existing = await this.findEnvironment(input.projectId, input.slug);
    if (existing) throw new Error('Slug already exists');

    const env: Environment = {
      id: crypto.randomUUID(),
      name: input.name,
      slug: input.slug,
      projectId: input.projectId,
      resourceId: input.resourceId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.environments.set(env.id, env);
    return env;
  }

  async listEnvironments(
    projectId: string,
    _tx?: Prisma.TransactionClient
  ): Promise<Environment[]> {
    return Array.from(this.environments.values()).filter((e) => e.projectId === projectId);
  }

  async findEnvironment(projectId: string, slug: string): Promise<Environment | null> {
    for (const env of this.environments.values()) {
      if (env.projectId === projectId && env.slug === slug) {
        return env;
      }
    }
    return null;
  }

  async findEnvironmentByResourceId(resourceId: string): Promise<Environment | null> {
    for (const env of this.environments.values()) {
      if (env.resourceId === resourceId) {
        return env;
      }
    }
    return null;
  }

  async listMembershipsByUser(userId: string): Promise<ProjectMember[]> {
    return Array.from(this.members.values()).filter((m) => m.userId === userId);
  }
}

export class InMemoryCredentialRepository implements CredentialRepository {
  private credentials: Map<string, Credential> = new Map();

  async create(input: CreateCredentialInput): Promise<Credential> {
    const cred: Credential = {
      id: crypto.randomUUID(),
      type: input.type,
      subjectId: input.subjectId,
      name: input.name,
      digest: input.digest,
      digestKeyId: input.digestKeyId,
      prefix: input.prefix,
      scopes: input.scopes,
      audience: input.audience,
      targetType: input.targetType,
      targetId: input.targetId,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      revokedAt: input.revokedAt,
      revokedReason: input.revokedReason,
      lastUsedAt: null,
      version: crypto.randomUUID(),
    };
    this.credentials.set(cred.id, cred);
    return cred;
  }

  async findById(id: string): Promise<Credential | null> {
    return this.credentials.get(id) ?? null;
  }

  async findByDigest(digest: string): Promise<Credential | null> {
    for (const cred of this.credentials.values()) {
      if (cred.digest === digest) {
        return cred;
      }
    }
    return null;
  }

  async findBySubject(subjectId: string, type?: Credential['type']): Promise<Credential[]> {
    const result: Credential[] = [];
    for (const cred of this.credentials.values()) {
      if (cred.subjectId === subjectId && (!type || cred.type === type)) {
        result.push(cred);
      }
    }
    return result;
  }

  async findByTarget(targetType: string, targetId: string): Promise<Credential[]> {
    return Array.from(this.credentials.values()).filter(
      (credential) => credential.targetType === targetType && credential.targetId === targetId
    );
  }

  async updateDigest(id: string, digest: string, digestKeyId: string): Promise<void> {
    const cred = this.credentials.get(id);
    if (cred) {
      cred.digest = digest;
      cred.digestKeyId = digestKeyId;
      cred.version = crypto.randomUUID();
    }
  }

  async revoke(id: string, reason: string): Promise<void> {
    const cred = this.credentials.get(id);
    if (cred) {
      cred.revokedAt = new Date();
      cred.revokedReason = reason;
      cred.version = crypto.randomUUID();
    }
  }

  async revokeByTarget(targetType: string, targetId: string, reason: string): Promise<number> {
    let count = 0;
    for (const cred of this.credentials.values()) {
      if (cred.targetType === targetType && cred.targetId === targetId && !cred.revokedAt) {
        cred.revokedAt = new Date();
        cred.revokedReason = reason;
        cred.version = crypto.randomUUID();
        count++;
      }
    }
    return count;
  }

  async updateLastUsed(id: string): Promise<void> {
    const cred = this.credentials.get(id);
    if (cred) {
      cred.lastUsedAt = new Date();
    }
  }
}

export class InMemoryApprovalGrantRepository implements ApprovalGrantRepository {
  private grants: Map<string, ApprovalGrant> = new Map();

  async create(
    input: CreateApprovalGrantInput,
    _tx?: Prisma.TransactionClient
  ): Promise<ApprovalGrant> {
    const grant: ApprovalGrant = {
      id: input.id ?? crypto.randomUUID(),
      requestId: input.requestId,
      resourceId: input.resourceId,
      projectId: input.projectId ?? null,
      environmentId: input.environmentId ?? null,
      requesterId: input.requesterId,
      requesterType: input.requesterType,
      authKind: input.authKind,
      authFamily: input.authFamily ?? 'DISCORD',
      audience: input.audience ?? 'purrmission-bot',
      action: input.action,
      targetType: input.targetType ?? 'RESOURCE',
      targetId: input.targetId ?? null,
      targetKey: input.targetKey ?? null,
      canonicalKeySet: input.canonicalKeySet ?? null,
      canonicalKeyDigest: input.canonicalKeyDigest ?? null,
      targetVersion: input.targetVersion,
      policyVersion: input.policyVersion,
      constraints: input.constraints ?? null,
      resolverId: input.resolverId ?? 'system',
      resolverType: input.resolverType ?? 'DISCORD_USER',
      resolverEvidence: input.resolverEvidence ?? null,
      createdAt: input.createdAt ?? new Date(),
      expiresAt: input.expiresAt,
      consumedAt: input.consumedAt ?? null,
      revokedAt: input.revokedAt ?? null,
      revokedReason: input.revokedReason ?? null,
    };
    this.grants.set(grant.id, grant);
    return grant;
  }

  async findById(id: string): Promise<ApprovalGrant | null> {
    return this.grants.get(id) ?? null;
  }

  async findByRequestId(requestId: string): Promise<ApprovalGrant | null> {
    for (const grant of this.grants.values()) {
      if (grant.requestId === requestId) {
        return grant;
      }
    }
    return null;
  }

  async findMetadataByRequestId(
    requestId: string
  ): Promise<ApprovalGrantMetadataProjection | null> {
    const grant = Array.from(this.grants.values()).find((item) => item.requestId === requestId);
    if (!grant) return null;
    const {
      id,
      resourceId,
      projectId,
      environmentId,
      requesterId,
      action,
      targetType,
      targetId,
      targetKey,
      canonicalKeyDigest,
      expiresAt,
      consumedAt,
      revokedAt,
    } = grant;
    return {
      id,
      requestId,
      resourceId,
      projectId,
      environmentId,
      requesterId,
      action,
      targetType,
      targetId,
      targetKey,
      canonicalKeyDigest,
      expiresAt,
      consumedAt,
      revokedAt,
    };
  }

  async findActiveUnconsumed(
    resourceId: string,
    requesterId: string,
    action: string,
    targetKey: string | null,
    canonicalKeyDigest?: string | null
  ): Promise<ApprovalGrant | null> {
    const now = new Date();
    for (const grant of this.grants.values()) {
      if (
        grant.resourceId === resourceId &&
        grant.requesterId === requesterId &&
        grant.action === action &&
        grant.consumedAt === null &&
        grant.revokedAt === null &&
        grant.expiresAt > now
      ) {
        if (canonicalKeyDigest !== undefined && canonicalKeyDigest !== null) {
          if (grant.canonicalKeyDigest === canonicalKeyDigest) return grant;
        } else if (targetKey !== null) {
          if (grant.targetKey === targetKey) return grant;
        } else {
          return grant;
        }
      }
    }
    return null;
  }

  async consume(id: string, _tx?: Prisma.TransactionClient): Promise<boolean> {
    const grant = this.grants.get(id);
    if (
      grant &&
      grant.consumedAt === null &&
      grant.revokedAt === null &&
      grant.expiresAt > new Date()
    ) {
      grant.consumedAt = new Date();
      return true;
    }
    return false;
  }

  async revoke(id: string, reason?: string, _tx?: Prisma.TransactionClient): Promise<boolean> {
    const grant = this.grants.get(id);
    if (grant && grant.revokedAt === null) {
      grant.revokedAt = new Date();
      grant.revokedReason = reason ?? null;
      return true;
    }
    return false;
  }

  async pruneStaleGrants(
    options: { now?: Date; consumedRetentionMs?: number } = {},
    _tx?: Prisma.TransactionClient
  ): Promise<number> {
    const now = options.now ?? new Date();
    const consumedRetentionMs = options.consumedRetentionMs ?? 24 * 60 * 60 * 1000;
    const consumedCutoff = new Date(now.getTime() - consumedRetentionMs);
    let removed = 0;
    for (const [id, grant] of this.grants.entries()) {
      const isExpired = grant.expiresAt < now;
      const isOldConsumed = grant.consumedAt !== null && grant.consumedAt < consumedCutoff;
      if (isExpired || isOldConsumed) {
        this.grants.delete(id);
        removed++;
      }
    }
    return removed;
  }
}

export class InMemoryCallbackDestinationRepository implements CallbackDestinationRepository {
  private destinations: Map<string, CallbackDestination> = new Map();

  async create(
    input: CreateCallbackDestinationInput,
    _tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination> {
    const dest: CallbackDestination = {
      id: input.id || crypto.randomUUID(),
      resourceId: input.resourceId,
      projectId: input.projectId ?? null,
      name: input.name ?? null,
      url: input.url,
      status: input.status ?? 'PENDING_VERIFICATION',
      keyId: input.keyId,
      encryptedSecret: input.encryptedSecret,
      verificationToken: input.verificationToken ?? null,
      verificationChallengeExpiresAt: input.verificationChallengeExpiresAt ?? null,
      verifiedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.destinations.set(dest.id, dest);
    return { ...dest };
  }

  async findById(id: string, _tx?: Prisma.TransactionClient): Promise<CallbackDestination | null> {
    const dest = this.destinations.get(id);
    return dest ? { ...dest } : null;
  }

  async findByResourceId(
    resourceId: string,
    status?: CallbackDestinationStatus,
    _tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const results: CallbackDestination[] = [];
    for (const dest of this.destinations.values()) {
      if (dest.resourceId === resourceId && (!status || dest.status === status)) {
        results.push({ ...dest });
      }
    }
    return results;
  }

  async findByProjectId(
    projectId: string,
    status?: CallbackDestinationStatus,
    _tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const results: CallbackDestination[] = [];
    for (const dest of this.destinations.values()) {
      if (dest.projectId === projectId && (!status || dest.status === status)) {
        results.push({ ...dest });
      }
    }
    return results;
  }

  async findMetadataByResourceId(
    resourceId: string,
    _tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection[]> {
    const results: CallbackDestinationMetadataProjection[] = [];
    for (const dest of this.destinations.values()) {
      if (dest.resourceId === resourceId) {
        results.push({
          id: dest.id,
          resourceId: dest.resourceId,
          projectId: dest.projectId,
          name: dest.name,
          url: dest.url,
          status: dest.status,
          verifiedAt: dest.verifiedAt,
          createdAt: dest.createdAt,
          updatedAt: dest.updatedAt,
        });
      }
    }
    return results;
  }

  async findMetadataById(
    id: string,
    _tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection | null> {
    const dest = this.destinations.get(id);
    if (!dest) return null;
    return {
      id: dest.id,
      resourceId: dest.resourceId,
      projectId: dest.projectId,
      name: dest.name,
      url: dest.url,
      status: dest.status,
      verifiedAt: dest.verifiedAt,
      createdAt: dest.createdAt,
      updatedAt: dest.updatedAt,
    };
  }

  async updateStatus(
    id: string,
    status: CallbackDestinationStatus,
    verifiedAt?: Date | null,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const dest = this.destinations.get(id);
    if (dest) {
      dest.status = status;
      if (verifiedAt !== undefined) dest.verifiedAt = verifiedAt;
      if (status !== 'PENDING_VERIFICATION') {
        dest.verificationToken = null;
        dest.verificationChallengeExpiresAt = null;
      }
      dest.updatedAt = new Date();
    }
  }

  async updateVerificationChallenge(
    id: string,
    verificationToken: string,
    verificationChallengeExpiresAt: Date,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const dest = this.destinations.get(id);
    if (dest) {
      dest.verificationToken = verificationToken;
      dest.verificationChallengeExpiresAt = verificationChallengeExpiresAt;
      dest.updatedAt = new Date();
    }
  }

  async rotateSecret(
    id: string,
    keyId: string,
    encryptedSecret: string,
    _tx?: Prisma.TransactionClient
  ): Promise<void> {
    const dest = this.destinations.get(id);
    if (dest) {
      dest.keyId = keyId;
      dest.encryptedSecret = encryptedSecret;
      dest.updatedAt = new Date();
    }
  }

  async delete(id: string, _tx?: Prisma.TransactionClient): Promise<void> {
    this.destinations.delete(id);
  }
}

export class InMemoryWebSessionRepository implements WebSessionRepository {
  public attempts: Map<string, WebOAuthAttempt> = new Map();
  public sessions: Map<string, WebSession> = new Map();
  public bearers: Map<string, WebBearerToken> = new Map();

  async createAttempt(input: CreateWebOAuthAttemptInput): Promise<WebOAuthAttempt> {
    for (const existing of this.attempts.values()) {
      if (
        existing.stateDigest === input.stateDigest ||
        existing.attemptCookieDigest === input.attemptCookieDigest
      ) {
        throw new DuplicateError('Duplicate OAuth attempt digest');
      }
    }
    const attempt: WebOAuthAttempt = {
      id: input.id ?? crypto.randomUUID(),
      stateDigest: input.stateDigest,
      attemptCookieDigest: input.attemptCookieDigest,
      digestKeyId: input.digestKeyId,
      purpose: input.purpose,
      initiatingSessionId: input.initiatingSessionId,
      initiatingUserId: input.initiatingUserId,
      returnTo: input.returnTo,
      createdAt: input.createdAt ?? new Date(),
      expiresAt: input.expiresAt,
      consumedAt: null,
    };
    this.attempts.set(attempt.id, attempt);
    return { ...attempt };
  }

  async findAttemptByStateDigest(stateDigest: string): Promise<WebOAuthAttempt | null> {
    for (const attempt of this.attempts.values()) {
      if (attempt.stateDigest === stateDigest) {
        return { ...attempt };
      }
    }
    return null;
  }

  async consumeAttemptAtomically(
    stateDigest: string,
    attemptCookieDigest: string,
    now: Date
  ): Promise<WebOAuthAttempt | null> {
    for (const attempt of this.attempts.values()) {
      if (
        attempt.stateDigest === stateDigest &&
        attempt.attemptCookieDigest === attemptCookieDigest &&
        attempt.consumedAt === null &&
        attempt.expiresAt > now
      ) {
        attempt.consumedAt = now;
        return { ...attempt };
      }
    }
    return null;
  }

  async pruneExpiredAttempts(now = new Date()): Promise<number> {
    let count = 0;
    for (const [id, attempt] of this.attempts.entries()) {
      if (attempt.expiresAt <= now || attempt.consumedAt !== null) {
        this.attempts.delete(id);
        count++;
      }
    }
    return count;
  }

  async createSession(input: CreateWebSessionInput): Promise<WebSession> {
    for (const existing of this.sessions.values()) {
      if (existing.secretDigest === input.secretDigest) {
        throw new DuplicateError('Duplicate web session digest');
      }
    }
    const session: WebSession = {
      id: input.id ?? crypto.randomUUID(),
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername,
      discordGlobalName: input.discordGlobalName,
      discordAvatar: input.discordAvatar,
      secretDigest: input.secretDigest,
      digestKeyId: input.digestKeyId,
      csrfVersion: input.csrfVersion,
      createdAt: input.createdAt,
      lastSeenAt: input.lastSeenAt,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      recentAuthAt: input.recentAuthAt,
      revokedAt: input.revokedAt ?? null,
      revokedReason: input.revokedReason ?? null,
      deviceLabel: input.deviceLabel,
      lastUsedIp: input.lastUsedIp,
    };
    this.sessions.set(session.id, session);
    return { ...session };
  }

  async findSessionById(id: string): Promise<WebSession | null> {
    const found = this.sessions.get(id);
    return found ? { ...found } : null;
  }

  async findSessionBySecretDigest(secretDigest: string): Promise<WebSession | null> {
    for (const session of this.sessions.values()) {
      if (session.secretDigest === secretDigest) {
        return { ...session };
      }
    }
    return null;
  }

  async listSessionsByUserId(discordUserId: string): Promise<WebSession[]> {
    return Array.from(this.sessions.values())
      .filter((s) => s.discordUserId === discordUserId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((s) => ({ ...s }));
  }

  async touchSession(
    id: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
    lastUsedIp?: string | null
  ): Promise<void> {
    const session = this.sessions.get(id);
    if (session && !session.revokedAt) {
      session.lastSeenAt = lastSeenAt;
      session.idleExpiresAt = idleExpiresAt;
      if (lastUsedIp !== undefined) {
        session.lastUsedIp = lastUsedIp;
      }
    }
  }

  async updateSessionDigest(id: string, secretDigest: string, digestKeyId: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.secretDigest = secretDigest;
      session.digestKeyId = digestKeyId;
    }
  }

  async revokeSessionWithBearers(
    sessionId: string,
    reason: string,
    now: Date
  ): Promise<{ sessionRevoked: boolean; revokedBearerCount: number }> {
    const session = this.sessions.get(sessionId);
    let sessionRevoked = false;
    if (session && !session.revokedAt) {
      session.revokedAt = now;
      session.revokedReason = reason;
      sessionRevoked = true;
    }
    let revokedBearerCount = 0;
    for (const bearer of this.bearers.values()) {
      if (bearer.parentSessionId === sessionId && !bearer.revokedAt) {
        bearer.revokedAt = now;
        bearer.revokedReason = `parent-session:${reason}`;
        revokedBearerCount++;
      }
    }
    return { sessionRevoked, revokedBearerCount };
  }

  async pruneExpiredSessions(now = new Date()): Promise<number> {
    let count = 0;
    for (const [id, session] of this.sessions.entries()) {
      if (session.absoluteExpiresAt <= now) {
        this.sessions.delete(id);
        for (const [bearerId, bearer] of this.bearers.entries()) {
          if (bearer.parentSessionId === id) {
            this.bearers.delete(bearerId);
          }
        }
        count++;
      }
    }
    return count;
  }

  async createBearerToken(input: CreateWebBearerTokenInput): Promise<WebBearerToken> {
    for (const existing of this.bearers.values()) {
      if (existing.secretDigest === input.secretDigest) {
        throw new DuplicateError('Duplicate web bearer digest');
      }
    }
    const bearer: WebBearerToken = {
      id: input.id ?? crypto.randomUUID(),
      parentSessionId: input.parentSessionId,
      discordUserId: input.discordUserId,
      secretDigest: input.secretDigest,
      digestKeyId: input.digestKeyId,
      audience: input.audience,
      createdAt: input.createdAt ?? new Date(),
      expiresAt: input.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      revokedReason: null,
    };
    this.bearers.set(bearer.id, bearer);
    return { ...bearer };
  }

  async findBearerById(id: string): Promise<WebBearerToken | null> {
    const found = this.bearers.get(id);
    return found ? { ...found } : null;
  }

  async findBearerBySecretDigest(secretDigest: string): Promise<WebBearerToken | null> {
    for (const bearer of this.bearers.values()) {
      if (bearer.secretDigest === secretDigest) {
        return { ...bearer };
      }
    }
    return null;
  }

  async updateBearerLastUsed(id: string, lastUsedAt: Date): Promise<void> {
    const bearer = this.bearers.get(id);
    if (bearer && !bearer.revokedAt) {
      bearer.lastUsedAt = lastUsedAt;
    }
  }

  async updateBearerDigest(id: string, secretDigest: string, digestKeyId: string): Promise<void> {
    const bearer = this.bearers.get(id);
    if (bearer) {
      bearer.secretDigest = secretDigest;
      bearer.digestKeyId = digestKeyId;
    }
  }

  async revokeBearerToken(id: string, reason: string, now: Date): Promise<boolean> {
    const bearer = this.bearers.get(id);
    if (bearer && !bearer.revokedAt) {
      bearer.revokedAt = now;
      bearer.revokedReason = reason;
      return true;
    }
    return false;
  }
}

/**
 * Create in-memory repositories for tests.
 */
export function createInMemoryRepositories(): Repositories {
  const resources = new InMemoryResourceRepository();
  const projects = new InMemoryProjectRepository();
  const guardians = new InMemoryGuardianRepository(resources);
  const approvalRequests = new InMemoryApprovalRequestRepository();
  const totp = new InMemoryTOTPRepository(resources);
  const resourceFields = new InMemoryResourceFieldRepository(resources);
  const audit = new InMemoryAuditRepository(projects);
  const auth = new InMemoryAuthRepository();
  const outbox = new InMemoryOutboxRepository();
  const credentials = new InMemoryCredentialRepository();
  const approvalGrants = new InMemoryApprovalGrantRepository();
  const callbackDestinations = new InMemoryCallbackDestinationRepository();
  const webSessions = new InMemoryWebSessionRepository();

  return {
    transaction: async (callback) => {
      const snapshotResources = new Map(resources.resources);
      const snapshotProjects = new Map(projects.projects);
      const snapshotEnvironments = new Map(projects.environments);
      const snapshotMembers = new Map(projects.members);
      try {
        return await callback({} as Prisma.TransactionClient);
      } catch (err) {
        resources.resources = snapshotResources;
        projects.projects = snapshotProjects;
        projects.environments = snapshotEnvironments;
        projects.members = snapshotMembers;
        throw err;
      }
    },
    resources,
    guardians,
    approvalRequests,
    totp,
    resourceFields,
    audit,
    auth,
    projects,
    outbox,
    credentials,
    approvalGrants,
    callbackDestinations,
    webSessions,
  };
}
