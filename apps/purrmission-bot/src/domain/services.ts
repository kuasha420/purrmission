/**
 * Canonical services barrel re-exporting `createServices`, `Services`,
 * service classes, and shared input/dependency types.
 */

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
import type {
  CreateApprovalRequestInput,
  CreateApprovalRequestResult,
  ServiceDependencies,
} from './services/types.js';

export {
  ApprovalService,
  CallbackDestinationService,
  ResourceService,
  type CreateApprovalRequestInput,
  type CreateApprovalRequestResult,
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
    baseDeps.repositories.transaction
  );

  const callbackDestinations = new CallbackDestinationService(
    baseDeps.repositories,
    audit,
    baseDeps.repositories.transaction
  );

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
