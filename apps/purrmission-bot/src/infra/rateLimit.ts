import { logger } from '../logging/logger.js';

interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  maxEntries: number;
}

interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

/**
 * Valid keys for rate limiting.
 * e.g., "userId:resourceId:action"
 */
type RateLimitKey = string;
const DEFAULT_MAX_ENTRIES = 10_000;
const LIMITER_CATEGORIES = new Set([
  'device-flow-initiate',
  'approve-session',
  'token-poll',
  'credential-validation-failure-check',
  'resource-credential-validation-failure-check',
  'get-2fa',
  'approval-create',
  'web-oauth-login',
  'web-oauth-callback',
  'web-bearer-mint',
  'web-bearer-validation-failure',
  'web-session-validation-failure',
]);

/** Return only the operation category; limiter keys can contain credentials, IPs, or subject IDs. */
export function limiterCategory(key: RateLimitKey): string {
  if (key.startsWith('req:2fa:')) {
    return 'get-2fa';
  }
  if (key.startsWith('sse:open:')) {
    return 'sse-open';
  }
  const firstColon = key.indexOf(':');
  if (firstColon > 0) {
    const prefix = key.slice(0, firstColon);
    if (LIMITER_CATEGORIES.has(prefix)) {
      return prefix;
    }
  }
  const lastColon = key.lastIndexOf(':');
  if (lastColon !== -1) {
    const suffix = key.slice(lastColon + 1);
    if (LIMITER_CATEGORIES.has(suffix)) {
      return suffix;
    }
  }
  return 'unknown';
}

export class RateLimiter {
  private buckets: Map<RateLimitKey, TokenBucket> = new Map();
  private config: RateLimitConfig;
  private cleanupInterval: NodeJS.Timeout | null = null;

  /**
   * @param windowMs - Time window in milliseconds
   * @param maxRequests - Max requests allowed in the window
   * @param maxEntries - Maximum number of tracked buckets before evicting oldest entries
   */
  constructor(
    windowMs: number = 60000,
    maxRequests: number = 10,
    maxEntries: number = DEFAULT_MAX_ENTRIES
  ) {
    this.config = { windowMs, maxRequests, maxEntries: Math.max(1, Math.floor(maxEntries)) };

    // Cleanup interval to remove stale buckets
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000 * 5); // Every 5 min
    this.cleanupInterval.unref(); // Allow process to exit if only the interval is active
  }

  /**
   * Stop the background cleanup interval. Safe to call multiple times.
   */
  stop(): void {
    if (this.cleanupInterval !== null) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  /**
   * Check if a request should be rate limited.
   * Returns true if request is allowed, false if limited.
   * Consumes a token if allowed.
   */
  check(key: RateLimitKey): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      if (this.buckets.size >= this.config.maxEntries) {
        this.cleanup(now);
        while (this.buckets.size >= this.config.maxEntries) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey === undefined) break;
          this.buckets.delete(oldestKey);
        }
      }
      bucket = {
        tokens: this.config.maxRequests,
        lastRefill: now,
      };
      this.buckets.set(key, bucket);
    }

    this.refill(bucket, now);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }

    logger.warn('Rate limit exceeded', { limiterCategory: limiterCategory(key) });
    return false;
  }

  /**
   * Probe if a key is rate limited without consuming a token.
   * Returns true if limited, false if allowed.
   */
  isLimited(key: RateLimitKey): boolean {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return false;
    }
    const tempBucket = { ...bucket };
    this.refill(tempBucket, now);
    return tempBucket.tokens < 1;
  }

  private refill(bucket: TokenBucket, now: number): void {
    const elapsed = now - bucket.lastRefill;
    if (elapsed > this.config.windowMs) {
      // Full refill after window passes (simple fixed window reset)
      bucket.tokens = this.config.maxRequests;
      bucket.lastRefill = now;
    }
  }

  private cleanup(now: number = Date.now()): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastRefill > this.config.windowMs * 2) {
        this.buckets.delete(key);
      }
    }
  }
}

// Singleton instance for global rate limiting
// Default: 10 requests per minute per key
export const rateLimiter = new RateLimiter(60000, 10);
