import { logger } from '../../logging/logger.js';
import { DomainError } from '../errors.js';
import type { ApprovalStatus } from '../models.js';

/**
 * Metadata-only event types emitted for approval request lifecycle transitions.
 */
export type ApprovalEventType =
  | 'REQUEST_SNAPSHOT'
  | 'REQUEST_CREATED'
  | 'REQUEST_APPROVED'
  | 'REQUEST_DENIED'
  | 'REQUEST_EXPIRED'
  | 'REQUEST_CANCELLED';

/**
 * Strictly metadata-only event payload for approval request updates.
 * NEVER includes secret values, TOTP codes, approval grants, or tokens.
 */
export interface ApprovalEvent {
  readonly requestId: string;
  readonly resourceId: string;
  readonly status: ApprovalStatus;
  readonly action: string;
  readonly requesterId: string;
  readonly updatedAt: string;
  readonly eventType: ApprovalEventType;
}

export type ApprovalEventListener = (event: ApprovalEvent) => void | Promise<void>;

export interface ApprovalEventBrokerOptions {
  /** Maximum active subscribers across all streams (PSL-INV-008). Default: 1000. */
  maxTotalSubscribers?: number;
  /** Maximum active subscribers watching a single request ID. Default: 100. */
  maxSubscribersPerRequest?: number;
  /** Maximum active subscribers per actor/principal subjectId. Default: 10. */
  maxSubscribersPerActor?: number;
}

export const DEFAULT_MAX_TOTAL_SUBSCRIBERS = 1_000;
export const DEFAULT_MAX_SUBSCRIBERS_PER_REQUEST = 100;
export const DEFAULT_MAX_SUBSCRIBERS_PER_ACTOR = 10;

const TERMINAL_APPROVAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set<ApprovalStatus>([
  'APPROVED',
  'DENIED',
  'EXPIRED',
  'CANCELLED',
]);

/**
 * Returns true when an approval status is terminal and no further transitions can occur.
 */
export function isTerminalApprovalStatus(status: ApprovalStatus): boolean {
  return TERMINAL_APPROVAL_STATUSES.has(status);
}

/**
 * Construct a frozen, strictly whitelisted metadata-only approval event.
 * Strips any accidental extra properties (grants, secrets, tokens, context).
 */
export function sanitizeApprovalEvent(event: ApprovalEvent): ApprovalEvent {
  return Object.freeze({
    requestId: String(event.requestId),
    resourceId: String(event.resourceId),
    status: event.status,
    action: String(event.action),
    requesterId: String(event.requesterId),
    updatedAt: String(event.updatedAt),
    eventType: event.eventType,
  });
}

/**
 * Raised when adding a subscriber would exceed bounded concurrency limits.
 */
export class SubscriberLimitError extends DomainError {
  constructor(message = 'Maximum active approval event subscribers reached') {
    super('RATE_LIMIT_EXCEEDED', message);
  }
}

interface SubscriptionEntry {
  readonly listener: ApprovalEventListener;
}

function normalizeLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
  return value;
}

/**
 * Bounded in-memory event broker for approval request metadata events.
 */
export class ApprovalEventBroker {
  private readonly maxTotalSubscribers: number;
  private readonly maxSubscribersPerRequest: number;
  private readonly maxSubscribersPerActor: number;
  private readonly requestSubscribers = new Map<string, Set<SubscriptionEntry>>();
  private readonly globalSubscribers = new Set<SubscriptionEntry>();
  private readonly actorSubscriberCounts = new Map<string, number>();
  private totalSubscribers = 0;

  constructor(options: ApprovalEventBrokerOptions = {}) {
    this.maxTotalSubscribers = normalizeLimit(
      options.maxTotalSubscribers,
      DEFAULT_MAX_TOTAL_SUBSCRIBERS,
      'maxTotalSubscribers'
    );
    this.maxSubscribersPerRequest = normalizeLimit(
      options.maxSubscribersPerRequest,
      DEFAULT_MAX_SUBSCRIBERS_PER_REQUEST,
      'maxSubscribersPerRequest'
    );
    this.maxSubscribersPerActor = normalizeLimit(
      options.maxSubscribersPerActor,
      DEFAULT_MAX_SUBSCRIBERS_PER_ACTOR,
      'maxSubscribersPerActor'
    );
  }

  private assertActorCapacity(actorKey?: string): void {
    if (actorKey === undefined) {
      return;
    }
    const current = this.actorSubscriberCounts.get(actorKey) ?? 0;
    if (current >= this.maxSubscribersPerActor) {
      throw new SubscriberLimitError(
        `Per-actor subscriber limit reached (${this.maxSubscribersPerActor}).`
      );
    }
  }

  private incrementActorCount(actorKey?: string): void {
    if (actorKey === undefined) {
      return;
    }
    const current = this.actorSubscriberCounts.get(actorKey) ?? 0;
    this.actorSubscriberCounts.set(actorKey, current + 1);
  }

  private decrementActorCount(actorKey?: string): void {
    if (actorKey === undefined) {
      return;
    }
    const current = this.actorSubscriberCounts.get(actorKey);
    if (current === undefined) {
      return;
    }
    if (current <= 1) {
      this.actorSubscriberCounts.delete(actorKey);
    } else {
      this.actorSubscriberCounts.set(actorKey, current - 1);
    }
  }

  /**
   * Subscribe to metadata events for a single approval request ID.
   * Returns an idempotent unsubscribe callback.
   */
  subscribeRequest(
    requestId: string,
    listener: ApprovalEventListener,
    actorKey?: string
  ): () => void {
    if (this.totalSubscribers >= this.maxTotalSubscribers) {
      throw new SubscriberLimitError(
        `Active subscriber limit reached (${this.maxTotalSubscribers}).`
      );
    }

    this.assertActorCapacity(actorKey);

    let bucket = this.requestSubscribers.get(requestId);
    if (bucket && bucket.size >= this.maxSubscribersPerRequest) {
      throw new SubscriberLimitError(
        `Per-request subscriber limit reached (${this.maxSubscribersPerRequest}).`
      );
    }

    if (!bucket) {
      bucket = new Set<SubscriptionEntry>();
      this.requestSubscribers.set(requestId, bucket);
    }

    const entry: SubscriptionEntry = { listener };
    bucket.add(entry);
    this.totalSubscribers += 1;
    this.incrementActorCount(actorKey);

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      const currentBucket = this.requestSubscribers.get(requestId);
      if (currentBucket && currentBucket.delete(entry)) {
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
        this.decrementActorCount(actorKey);
        if (currentBucket.size === 0) {
          this.requestSubscribers.delete(requestId);
        }
      }
    };
  }

  /**
   * Subscribe to all approval metadata events (used by multiplexed streams).
   * Subscribers MUST enforce per-event live capability authorization before forwarding.
   * Returns an idempotent unsubscribe callback.
   */
  subscribeAll(listener: ApprovalEventListener, actorKey?: string): () => void {
    if (this.totalSubscribers >= this.maxTotalSubscribers) {
      throw new SubscriberLimitError(
        `Active subscriber limit reached (${this.maxTotalSubscribers}).`
      );
    }

    this.assertActorCapacity(actorKey);

    const entry: SubscriptionEntry = { listener };
    this.globalSubscribers.add(entry);
    this.totalSubscribers += 1;
    this.incrementActorCount(actorKey);

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      if (this.globalSubscribers.delete(entry)) {
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
        this.decrementActorCount(actorKey);
      }
    };
  }

  /**
   * Publish a strictly metadata-only approval event to matching subscribers.
   * Listener exceptions are isolated and logged so one subscriber cannot disrupt others.
   */
  publish(event: ApprovalEvent): void {
    const safeEvent = sanitizeApprovalEvent(event);

    const requestBucket = this.requestSubscribers.get(safeEvent.requestId);
    const targets: SubscriptionEntry[] = [];
    if (requestBucket) {
      for (const entry of requestBucket) {
        targets.push(entry);
      }
    }
    for (const entry of this.globalSubscribers) {
      targets.push(entry);
    }

    for (const entry of targets) {
      try {
        const result = entry.listener(safeEvent);
        if (result instanceof Promise) {
          void result.catch((err: unknown) => {
            logger.warn('Async approval event subscriber rejected', {
              requestId: safeEvent.requestId,
              eventType: safeEvent.eventType,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err: unknown) {
        logger.warn('Approval event subscriber threw synchronously', {
          requestId: safeEvent.requestId,
          eventType: safeEvent.eventType,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Current total active subscribers across request and global streams. */
  getSubscriberCount(): number {
    return this.totalSubscribers;
  }

  /** Current active subscribers watching a specific request ID. */
  getRequestSubscriberCount(requestId: string): number {
    return this.requestSubscribers.get(requestId)?.size ?? 0;
  }

  /** Current active subscribers held by a specific actor/principal subjectId. */
  getActorSubscriberCount(actorKey: string): number {
    return this.actorSubscriberCounts.get(actorKey) ?? 0;
  }

  /** Remove all active subscribers (useful for shutdown and test isolation). */
  clear(): void {
    this.requestSubscribers.clear();
    this.globalSubscribers.clear();
    this.actorSubscriberCounts.clear();
    this.totalSubscribers = 0;
  }
}
