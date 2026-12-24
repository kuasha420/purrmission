import type { Prisma } from '@prisma/client';

import type { ApprovalRequestRepository } from './approval.repository.js';
import type { AuditRepository } from './audit.repository.js';
import type { AuthRepository } from './auth.repository.js';
import type { CallbackDestinationRepository } from './callback.repository.js';
import type { CredentialRepository } from './credential.repository.js';
import type { ResourceFieldRepository } from './field.repository.js';
import type { ApprovalGrantRepository } from './grant.repository.js';
import type { GuardianRepository } from './guardian.repository.js';
import type { OutboxRepository } from './outbox.repository.js';
import type { ProjectRepository } from './project.repository.js';
import type { ResourceRepository } from './resource.repository.js';
import type { TOTPRepository } from './totp.repository.js';
import type { WebSessionRepository } from './web-session.repository.js';

/**
 * Container for all repositories.
 * Used for dependency injection throughout the application.
 */
export interface Repositories {
  /** Required unit-of-work capability for mutations paired with audit/outbox writes. */
  transaction: <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  resources: ResourceRepository;
  guardians: GuardianRepository;
  approvalRequests: ApprovalRequestRepository;
  totp: TOTPRepository;
  resourceFields: ResourceFieldRepository;
  audit: AuditRepository;
  auth: AuthRepository;
  projects: ProjectRepository;
  outbox: OutboxRepository;
  credentials: CredentialRepository;
  approvalGrants: ApprovalGrantRepository;
  callbackDestinations: CallbackDestinationRepository;
  webSessions: WebSessionRepository;
}
