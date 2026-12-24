import type { RateLimiter } from '../../infra/rateLimit.js';
import type { AuditService } from '../audit.js';
import type { ApprovalEventBroker } from '../events/approval-events.js';
import type { ApprovalRequest, Guardian, Principal, Resource } from '../models.js';
import type { Repositories } from '../repositories.js';
import type { ApprovalService } from './approval.service.js';

/**
 * Service dependencies.
 */
export interface ServiceDependencies {
  repositories: Repositories;
  audit: AuditService;
  approval?: ApprovalService;
  approvalEvents?: ApprovalEventBroker;
  rateLimiter?: RateLimiter;
}

/**
 * Input for creating an approval request.
 */
export interface CreateApprovalRequestInput {
  resourceId: string;
  principal?: Principal;
  context?: Record<string, unknown>;
  callbackUrl?: string;
  expiresInMs?: number;
  // V2 typed fields:
  requesterId?: string;
  requesterType?: string;
  authKind?: string;
  authFamily?: string;
  audience?: string;
  action?: string;
  targetType?: string;
  targetId?: string | null;
  targetKey?: string | null;
  canonicalKeys?: readonly string[] | null;
  reason?: string;
  constraints?: Record<string, unknown> | null;
  idempotencyKey?: string;
}

/**
 * Result of creating an approval request.
 */
export interface CreateApprovalRequestResult {
  success: boolean;
  request?: ApprovalRequest;
  resource?: Resource;
  guardians?: Guardian[];
  error?: string;
  errorCode?: 'RATE_LIMITED';
}
