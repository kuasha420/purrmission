/**
 * Canonical services barrel re-exporting `createServices`, `Services`,
 * service classes, and shared input/dependency types.
 */

import type { WebAuthConfig } from '../config/webAuth.js';
import type { RateLimiter } from '../infra/rateLimit.js';
import { AuditService } from './audit.js';
import { AuthService } from './auth.js';
import { createRepositoryMetadataQueryService } from './metadata_persistence.js';
import type { MetadataQueryService } from './metadata_queries.js';
import type { DomainPorts } from './ports.js';
import { DomainPortsImpl } from './ports_impl.js';
import { ProjectService } from './project.js';
import type { Repositories } from './repositories.js';
import { ApprovalService } from './services/approval.service.js';
import { CallbackDestinationService } from './services/callback.service.js';
import { ResourceService } from './services/resource.service.js';
import { WebAuthService, type DiscordOAuthClient } from './services/web-auth.service.js';
import type {
  CreateApprovalRequestInput,
  CreateApprovalRequestResult,
  ServiceDependencies,
} from './services/types.js';

export {
  ApprovalService,
  CallbackDestinationService,
  ResourceService,
  WebAuthService,
  type CreateApprovalRequestInput,
  type CreateApprovalRequestResult,
  type DiscordOAuthClient,
  type ServiceDependencies,
};

/**
 * Container for all services.
 */
export interface Services {
  approval: ApprovalService;
  resource: ResourceService;
  audit: AuditService;
  auth: AuthService;
  webAuth: WebAuthService;
  project: ProjectService;
  ports: DomainPorts;
  metadata: MetadataQueryService;
  callbackDestinations: CallbackDestinationService;
}

/**
 * Create all services with the given dependencies.
 */
export function createServices(baseDeps: {
  repositories: Repositories;
  rateLimiter?: RateLimiter;
  webAuthConfig?: WebAuthConfig | null;
  discordOAuthClient?: DiscordOAuthClient;
  now?: () => Date;
}): Services {
  const audit = new AuditService(baseDeps);
  const fullDeps: ServiceDependencies = {
    ...baseDeps,
    audit,
  };

  const approval = new ApprovalService(fullDeps);
  fullDeps.approval = approval;
  const resource = new ResourceService(fullDeps);
  const project = new ProjectService(
    baseDeps.repositories.projects,
    resource,
    audit,
    baseDeps.repositories.transaction,
    {
      resources: baseDeps.repositories.resources,
      guardians: baseDeps.repositories.guardians,
      credentials: baseDeps.repositories.credentials,
    }
  );

  const callbackDestinations = new CallbackDestinationService(
    baseDeps.repositories,
    audit,
    baseDeps.repositories.transaction
  );

  const webAuth = new WebAuthService({
    repositories: baseDeps.repositories,
    audit,
    rateLimiter: baseDeps.rateLimiter,
    config: baseDeps.webAuthConfig,
    discordOAuthClient: baseDeps.discordOAuthClient,
    now: baseDeps.now,
  });

  return {
    approval,
    resource,
    audit,
    auth: new AuthService(
      baseDeps.repositories.auth,
      baseDeps.repositories.credentials,
      audit,
      baseDeps.repositories.transaction
    ),
    webAuth,
    project,
    ports: new DomainPortsImpl(
      project,
      resource,
      approval,
      audit,
      baseDeps.repositories,
      callbackDestinations
    ),
    metadata: createRepositoryMetadataQueryService(baseDeps.repositories),
    callbackDestinations,
  };
}
