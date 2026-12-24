/**
 * Canonical repository barrel re-exporting all 12 aggregate repository
 * interfaces, Prisma implementations, and the `Repositories` container type.
 */

export type { Repositories } from './repositories/types.js';
export {
  PrismaResourceRepository,
  type ResourceRepository,
} from './repositories/resource.repository.js';
export {
  PrismaGuardianRepository,
  type GuardianRepository,
} from './repositories/guardian.repository.js';
export {
  PrismaApprovalRequestRepository,
  type ApprovalRequestRepository,
} from './repositories/approval.repository.js';
export {
  PrismaApprovalGrantRepository,
  type ApprovalGrantRepository,
} from './repositories/grant.repository.js';
export { PrismaTOTPRepository, type TOTPRepository } from './repositories/totp.repository.js';
export {
  PrismaResourceFieldRepository,
  type ResourceFieldRepository,
} from './repositories/field.repository.js';
export { PrismaAuditRepository, type AuditRepository } from './repositories/audit.repository.js';
export { PrismaOutboxRepository, type OutboxRepository } from './repositories/outbox.repository.js';
export { PrismaAuthRepository, type AuthRepository } from './repositories/auth.repository.js';
export {
  PrismaProjectRepository,
  type ProjectRepository,
} from './repositories/project.repository.js';
export {
  PrismaCredentialRepository,
  type CredentialRepository,
} from './repositories/credential.repository.js';
export {
  PrismaCallbackDestinationRepository,
  type CallbackDestinationRepository,
} from './repositories/callback.repository.js';
export {
  PrismaWebSessionRepository,
  type WebSessionRepository,
} from './repositories/web-session.repository.js';
