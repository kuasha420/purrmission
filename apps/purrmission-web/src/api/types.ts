export type Capability =
  | 'project.create'
  | 'project.view'
  | 'project.update'
  | 'project.delete'
  | 'project.transfer'
  | 'project.members.view'
  | 'project.members.manage'
  | 'environment.view'
  | 'environment.create'
  | 'environment.update'
  | 'environment.delete'
  | 'resource.create'
  | 'resource.view'
  | 'resource.policy.manage'
  | 'resource.delete'
  | 'resource.api-key.list'
  | 'resource.api-key.mint'
  | 'resource.api-key.rotate'
  | 'resource.api-key.revoke'
  | 'secret.metadata.read'
  | 'secret.value.read'
  | 'secret.write'
  | 'secret.delete'
  | 'totp.metadata.read'
  | 'totp.code.read'
  | 'totp.recovery.read'
  | 'totp.link.manage'
  | 'totp.account.manage'
  | 'guardian.view'
  | 'guardian.context.read'
  | 'guardian.manage'
  | 'request.create'
  | 'request.view-own'
  | 'request.queue.view'
  | 'request.decide'
  | 'request.cancel-own'
  | 'grant.consume'
  | 'audit.full.read'
  | 'audit.operational.read'
  | 'audit.queue.read'
  | 'audit.own.read'
  | 'audit.export'
  | 'callback.destination.manage'
  | 'callback.destination.verify'
  | 'callback.destination.view'
  | 'session.view-own'
  | 'session.revoke-own'
  | 'token.manage-own';

export type DecisionCode = 'ALLOW' | 'DENY' | 'APPROVAL_REQUIRED';

export type ReasonCode =
  | 'AUTHENTICATED_SUBJECT'
  | 'OWNER'
  | 'WRITER'
  | 'READER'
  | 'GUARDIAN'
  | 'GRANT'
  | 'SELF_APPROVAL_FORBIDDEN'
  | 'RECOVERY_KEY_OWNER_REQUIRED'
  | 'NO_ROLE'
  | 'INVALID_AUTH'
  | 'AUTH_SUBJECT_MISMATCH'
  | 'WRONG_AUDIENCE'
  | 'MISSING_CONTEXT'
  | 'TARGET_SCOPE_MISMATCH'
  | 'GRANT_EXPIRED'
  | 'GRANT_SCOPE_MISMATCH'
  | 'GRANT_INVALID'
  | 'SERVICE'
  | 'INSUFFICIENT_SCOPES';

export type AuthoritySource =
  | 'AUTHENTICATED_SUBJECT'
  | 'PROJECT_OWNER'
  | 'PROJECT_WRITER'
  | 'PROJECT_READER'
  | 'RESOURCE_OWNER'
  | 'EXPLICIT_GUARDIAN'
  | 'TOTP_OWNER'
  | 'SCOPED_CREDENTIAL'
  | 'APPROVAL_GRANT';

export type PolicyTarget =
  | { type: 'GLOBAL' }
  | { type: 'SUBJECT'; id: string }
  | { type: 'PROJECT'; id: string }
  | { type: 'ENVIRONMENT'; id: string }
  | { type: 'RESOURCE'; id: string }
  | { type: 'SECRET'; resourceId: string; key: string }
  | { type: 'TOTP_ACCOUNT'; id: string }
  | { type: 'APPROVAL_REQUEST'; id: string }
  | { type: 'APPROVAL_GRANT'; id: string };

export interface CapabilityDecisionDTO {
  capability: Capability;
  allowed: boolean;
  decisionCode: DecisionCode;
  reasonCode: ReasonCode;
  authoritySources: readonly AuthoritySource[];
  safeExplanation: string;
  approvalRequestId?: string;
  grantId?: string;
}

export interface ExactCapabilitySummaryDTO {
  target: PolicyTarget;
  decisions: readonly CapabilityDecisionDTO[];
}

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED' | 'CANCELLED';

export type ApprovalStreamEventType =
  | 'REQUEST_SNAPSHOT'
  | 'REQUEST_CREATED'
  | 'REQUEST_APPROVED'
  | 'REQUEST_DENIED'
  | 'REQUEST_EXPIRED'
  | 'REQUEST_CANCELLED';

export interface ApprovalStreamEvent {
  eventType: ApprovalStreamEventType;
  requestId: string;
  resourceId: string;
  status: ApprovalStatus;
  action: string;
  requesterId: string;
  updatedAt: string;
}

export interface WebSessionUser {
  id: string;
  username: string;
  globalName: string | null;
  avatarUrl: string | null;
}

export interface WebSessionDTO {
  sessionId: string;
  discordUserId: string;
  user: WebSessionUser;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
  idleExpiresAt: string | null;
  recentAuthAt: string | null;
  capabilities?: ExactCapabilitySummaryDTO;
}

export interface MetadataPage<T> {
  items: readonly T[];
  nextCursor: string | null;
}

export interface ProjectMetadataDTO {
  kind: 'PROJECT';
  id: string;
  name: string;
  description: string | null;
  policyVersion: string;
  createdAt: string;
  updatedAt: string;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface EnvironmentMetadataDTO {
  kind: 'ENVIRONMENT';
  id: string;
  projectId: string;
  resourceId?: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface ResourceMetadataDTO {
  kind: 'RESOURCE';
  id: string;
  projectId?: string;
  environmentId?: string;
  name: string;
  mode: string;
  version: string;
  createdAt: string;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface SecretMetadataDTO {
  kind: 'SECRET';
  id: string;
  projectId?: string;
  environmentId?: string;
  resourceId: string;
  key: string;
  version: string;
  createdAt: string;
  updatedAt: string;
  capabilities: ExactCapabilitySummaryDTO;
}

export interface ApiErrorPayload {
  error?: string;
  code?: string;
  message?: string;
  retryAfterSeconds?: number;
  correlationId?: string;
  details?: Record<string, unknown>;
}
