-- Drop redundant single-column indexes covered by leading column of existing @unique / composite indexes
DROP INDEX IF EXISTS "ResourceField_resourceId_idx";
DROP INDEX IF EXISTS "Guardian_resourceId_idx";
DROP INDEX IF EXISTS "Environment_projectId_idx";
DROP INDEX IF EXISTS "Credential_digest_idx";
DROP INDEX IF EXISTS "OutboxEvent_status_idx";
DROP INDEX IF EXISTS "CallbackDestination_resourceId_idx";

-- Add missing indexes for active audit, session, approval, and TTL-pruning queries
CREATE INDEX IF NOT EXISTS "AuditLog_environmentId_idx" ON "AuditLog"("environmentId");
CREATE INDEX IF NOT EXISTS "AuditLog_principalId_idx" ON "AuditLog"("principalId");
CREATE INDEX IF NOT EXISTS "AuditLog_retentionClass_createdAt_idx" ON "AuditLog"("retentionClass", "createdAt");
CREATE INDEX IF NOT EXISTS "AuthSession_status_idx" ON "AuthSession"("status");
CREATE INDEX IF NOT EXISTS "ApprovalRequest_status_expiresAt_idx" ON "ApprovalRequest"("status", "expiresAt");
CREATE INDEX IF NOT EXISTS "ApprovalRequest_resourceId_status_idx" ON "ApprovalRequest"("resourceId", "status");
CREATE INDEX IF NOT EXISTS "TOTPLinkConsent_expiresAt_idx" ON "TOTPLinkConsent"("expiresAt");
CREATE INDEX IF NOT EXISTS "TOTPDelegationConsent_expiresAt_idx" ON "TOTPDelegationConsent"("expiresAt");
