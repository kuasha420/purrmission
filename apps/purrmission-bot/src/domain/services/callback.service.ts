import crypto from 'node:crypto';
import type { Principal, CallbackDestinationMetadataProjection } from '../models.js';
import type { Repositories } from '../repositories.js';
import { AuditService, sanitizeUrlForAudit } from '../audit.js';
import { ForbiddenError } from '../auth.js';
import { ValidationError, NotFoundError } from '../errors.js';
import { hasCapability } from '../policy.js';
import { validatePrincipal } from '../principal.js';
import { encryptValue } from '../../infra/crypto.js';

/**
 * Service managing Owner-controlled callback destinations.
 */
export class CallbackDestinationService {
  constructor(
    private readonly repos: Repositories,
    private readonly audit: AuditService,
    private readonly transaction: Repositories['transaction']
  ) {}

  private ensureValidPrincipal(principal: Principal): void {
    const check = validatePrincipal(principal);
    if (!check.valid) {
      throw new ForbiddenError(check.safeExplanation ?? 'Invalid principal authentication');
    }
  }

  private async resolveOptionalProjectId(
    resourceId: string,
    providedProjectId?: string | null
  ): Promise<string | undefined> {
    if (providedProjectId) return providedProjectId;
    const env = await this.repos.projects.findEnvironmentByResourceId(resourceId);
    return env?.projectId ?? undefined;
  }

  private async throwVisibilityAwareDenied(
    principal: Principal,
    resourceId: string,
    projectId: string | undefined,
    explanation: string
  ): Promise<never> {
    const viewAuth = await hasCapability(this.repos, principal, 'resource.view', {
      resourceId,
      projectId,
    });
    if (!viewAuth.allowed) {
      throw new NotFoundError('Resource not found.');
    }
    throw new ForbiddenError(explanation);
  }

  async createDestination(
    input: {
      resourceId: string;
      projectId?: string;
      name?: string;
      url: string;
      secret?: string;
    },
    principal: Principal
  ): Promise<{
    destination: CallbackDestinationMetadataProjection;
    secret: string;
    secretGenerated: boolean;
    verificationToken: string;
  }> {
    this.ensureValidPrincipal(principal);
    const projectId = await this.resolveOptionalProjectId(input.resourceId, input.projectId);

    const auth = await hasCapability(this.repos, principal, 'callback.destination.manage', {
      resourceId: input.resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_REGISTER',
        surface: 'DOMAIN',
        operation: 'callback.destination.create',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: input.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: input.resourceId,
        projectId,
        payload: { name: input.name ?? null, url: sanitizeUrlForAudit(input.url) },
      });
      await this.throwVisibilityAwareDenied(
        principal,
        input.resourceId,
        projectId,
        auth.safeExplanation
      );
    }

    const resource = await this.repos.resources.findMetadataById(input.resourceId);
    if (!resource) {
      throw new NotFoundError('Resource not found.');
    }

    // Validate URL scheme and format
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.url);
    } catch {
      throw new ValidationError('Invalid callback destination URL.');
    }

    const isTestEnv = process.env.NODE_ENV === 'test';
    const allowPrivate = isTestEnv && process.env.ALLOW_PRIVATE_WEBHOOKS === 'true';
    if (parsedUrl.protocol !== 'https:' && !(allowPrivate && parsedUrl.protocol === 'http:')) {
      throw new ValidationError('Callback destination URL must use HTTPS protocol.');
    }

    const port = parsedUrl.port
      ? Number(parsedUrl.port)
      : parsedUrl.protocol === 'https:'
        ? 443
        : 80;
    if (port !== 443 && port !== 8443 && !(allowPrivate && (port === 80 || port > 1024))) {
      throw new ValidationError(`Callback destination port ${port} is not allowed.`);
    }

    if (input.secret !== undefined && (input.secret.length < 16 || input.secret.length > 256)) {
      throw new ValidationError('Callback signing secret must be between 16 and 256 characters.');
    }
    const secretGenerated = input.secret === undefined;
    const plaintextSecret = input.secret ?? crypto.randomBytes(32).toString('hex');
    const encryptedSecret = encryptValue(plaintextSecret);
    const verificationToken = crypto.randomUUID();
    const challengeExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    const created = await this.transaction(async (tx) => {
      const dest = await this.repos.callbackDestinations.create(
        {
          resourceId: input.resourceId,
          projectId: projectId ?? null,
          name: input.name ?? null,
          url: input.url,
          keyId: 'default',
          encryptedSecret,
          status: 'PENDING_VERIFICATION',
          verificationToken,
          verificationChallengeExpiresAt: challengeExpiresAt,
        },
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'CALLBACK_REGISTER',
          surface: 'DOMAIN',
          operation: 'callback.destination.create',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: input.resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: input.resourceId,
          projectId,
          payload: {
            destinationId: dest.id,
            name: input.name ?? null,
            url: sanitizeUrlForAudit(dest.url),
            status: dest.status,
          },
        },
        tx
      );

      return dest;
    });

    return {
      destination: {
        id: created.id,
        resourceId: created.resourceId,
        projectId: created.projectId,
        name: created.name,
        url: created.url,
        status: created.status,
        verifiedAt: created.verifiedAt,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      },
      secret: plaintextSecret,
      secretGenerated,
      verificationToken,
    };
  }

  async verifyDestination(
    destinationId: string,
    token: string,
    principal: Principal
  ): Promise<CallbackDestinationMetadataProjection> {
    this.ensureValidPrincipal(principal);

    const destination = await this.repos.callbackDestinations.findById(destinationId);
    if (!destination) {
      throw new NotFoundError('Callback destination not found.');
    }

    const projectId = destination.projectId ?? undefined;
    const auth = await hasCapability(this.repos, principal, 'callback.destination.verify', {
      resourceId: destination.resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_VERIFY',
        surface: 'DOMAIN',
        operation: 'callback.destination.verify',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: { destinationId },
      });
      await this.throwVisibilityAwareDenied(
        principal,
        destination.resourceId,
        projectId,
        auth.safeExplanation
      );
    }

    if (destination.status !== 'PENDING_VERIFICATION') {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_VERIFY',
        surface: 'DOMAIN',
        operation: 'callback.destination.verify',
        outcomeCode: 'FAILURE',
        decisionCode: 'ALLOW',
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: {
          destinationId,
          error: 'INVALID_STATUS_FOR_VERIFICATION',
          status: destination.status,
        },
      });
      throw new ValidationError('Callback destination is not in PENDING_VERIFICATION status.');
    }

    if (
      !destination.verificationToken ||
      destination.verificationToken !== token ||
      !destination.verificationChallengeExpiresAt ||
      destination.verificationChallengeExpiresAt < new Date()
    ) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_VERIFY',
        surface: 'DOMAIN',
        operation: 'callback.destination.verify',
        outcomeCode: 'FAILURE',
        decisionCode: 'ALLOW',
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: { destinationId, error: 'INVALID_OR_EXPIRED_TOKEN' },
      });
      throw new ValidationError('Invalid or expired destination verification challenge token.');
    }

    const now = new Date();
    await this.transaction(async (tx) => {
      await this.repos.callbackDestinations.updateStatus(destinationId, 'ACTIVE', now, tx);

      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'CALLBACK_VERIFY',
          surface: 'DOMAIN',
          operation: 'callback.destination.verify',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: destination.resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: destination.resourceId,
          projectId: destination.projectId,
          payload: { destinationId, status: 'ACTIVE' },
        },
        tx
      );
    });

    const updated = await this.repos.callbackDestinations.findMetadataById(destinationId);
    if (!updated) throw new NotFoundError('Destination not found after verification.');
    return updated;
  }

  async rotateSecret(destinationId: string, principal: Principal): Promise<{ secret: string }> {
    this.ensureValidPrincipal(principal);

    const destination = await this.repos.callbackDestinations.findById(destinationId);
    if (!destination) {
      throw new NotFoundError('Callback destination not found.');
    }

    const projectId = destination.projectId ?? undefined;
    const auth = await hasCapability(this.repos, principal, 'callback.destination.manage', {
      resourceId: destination.resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_ROTATE_SECRET',
        surface: 'DOMAIN',
        operation: 'callback.destination.rotate-secret',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: { destinationId },
      });
      await this.throwVisibilityAwareDenied(
        principal,
        destination.resourceId,
        projectId,
        auth.safeExplanation
      );
    }

    const plaintextSecret = crypto.randomBytes(32).toString('hex');
    const encryptedSecret = encryptValue(plaintextSecret);

    await this.transaction(async (tx) => {
      await this.repos.callbackDestinations.rotateSecret(
        destinationId,
        'default',
        encryptedSecret,
        tx
      );

      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'CALLBACK_ROTATE_SECRET',
          surface: 'DOMAIN',
          operation: 'callback.destination.rotate-secret',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: destination.resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: destination.resourceId,
          projectId: destination.projectId,
          payload: { destinationId },
        },
        tx
      );
    });

    return { secret: plaintextSecret };
  }

  async disableDestination(
    destinationId: string,
    principal: Principal
  ): Promise<CallbackDestinationMetadataProjection> {
    this.ensureValidPrincipal(principal);

    const destination = await this.repos.callbackDestinations.findById(destinationId);
    if (!destination) {
      throw new NotFoundError('Callback destination not found.');
    }

    const projectId = destination.projectId ?? undefined;
    const auth = await hasCapability(this.repos, principal, 'callback.destination.manage', {
      resourceId: destination.resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_DISABLE',
        surface: 'DOMAIN',
        operation: 'callback.destination.disable',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: { destinationId },
      });
      await this.throwVisibilityAwareDenied(
        principal,
        destination.resourceId,
        projectId,
        auth.safeExplanation
      );
    }

    await this.transaction(async (tx) => {
      await this.repos.callbackDestinations.updateStatus(destinationId, 'DISABLED', undefined, tx);

      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'CALLBACK_DISABLE',
          surface: 'DOMAIN',
          operation: 'callback.destination.disable',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: destination.resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: destination.resourceId,
          projectId: destination.projectId,
          payload: { destinationId, status: 'DISABLED' },
        },
        tx
      );
    });

    const updated = await this.repos.callbackDestinations.findMetadataById(destinationId);
    if (!updated) throw new NotFoundError('Destination not found after disabling.');
    return updated;
  }

  async deleteDestination(destinationId: string, principal: Principal): Promise<void> {
    this.ensureValidPrincipal(principal);

    const destination = await this.repos.callbackDestinations.findById(destinationId);
    if (!destination) {
      throw new NotFoundError('Callback destination not found.');
    }

    const projectId = destination.projectId ?? undefined;
    const auth = await hasCapability(this.repos, principal, 'callback.destination.manage', {
      resourceId: destination.resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_DELETE',
        surface: 'DOMAIN',
        operation: 'callback.destination.delete',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: destination.resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId: destination.resourceId,
        projectId: destination.projectId,
        payload: { destinationId },
      });
      await this.throwVisibilityAwareDenied(
        principal,
        destination.resourceId,
        projectId,
        auth.safeExplanation
      );
    }

    await this.transaction(async (tx) => {
      await this.repos.callbackDestinations.delete(destinationId, tx);

      await this.audit.log(
        {
          eventFamily: 'RESOURCE_CONFIGURATION',
          eventType: 'CALLBACK_DELETE',
          surface: 'DOMAIN',
          operation: 'callback.destination.delete',
          outcomeCode: 'SUCCESS',
          decisionCode: 'ALLOW',
          reasonCode: auth.reasonCode,
          authoritySources: auth.authoritySources,
          targetType: 'RESOURCE',
          targetId: destination.resourceId,
          actorType: principal.type,
          principalId: principal.id,
          actorId: principal.subjectId,
          authKind: principal.authKind,
          resourceId: destination.resourceId,
          projectId: destination.projectId,
          payload: { destinationId },
        },
        tx
      );
    });
  }

  async listDestinations(
    resourceId: string,
    principal: Principal
  ): Promise<CallbackDestinationMetadataProjection[]> {
    this.ensureValidPrincipal(principal);
    const projectId = await this.resolveOptionalProjectId(resourceId);

    const auth = await hasCapability(this.repos, principal, 'callback.destination.view', {
      resourceId,
      projectId,
    });

    if (!auth.allowed) {
      await this.audit.log({
        eventFamily: 'RESOURCE_CONFIGURATION',
        eventType: 'CALLBACK_LIST',
        surface: 'DOMAIN',
        operation: 'callback.destination.list',
        outcomeCode: 'DENIED',
        decisionCode: auth.decisionCode,
        reasonCode: auth.reasonCode,
        authoritySources: auth.authoritySources,
        targetType: 'RESOURCE',
        targetId: resourceId,
        actorType: principal.type,
        principalId: principal.id,
        actorId: principal.subjectId,
        authKind: principal.authKind,
        resourceId,
        projectId,
        payload: { resourceId },
      });
      await this.throwVisibilityAwareDenied(principal, resourceId, projectId, auth.safeExplanation);
    }

    return this.repos.callbackDestinations.findMetadataByResourceId(resourceId);
  }
}
