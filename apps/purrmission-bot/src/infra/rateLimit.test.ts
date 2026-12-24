import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, limiterCategory } from './rateLimit.js';

describe('RateLimiter', () => {
  it('should allow requests within limit', () => {
    const limiter = new RateLimiter(1000, 2);
    try {
      assert.equal(limiter.check('user-1'), true);
      assert.equal(limiter.check('user-1'), true);
      assert.equal(limiter.check('user-1'), false);
    } finally {
      limiter.stop();
    }
  });

  it('should use separate buckets for different keys', () => {
    const limiter = new RateLimiter(1000, 1);
    try {
      assert.equal(limiter.check('user-1'), true);
      assert.equal(limiter.check('user-1'), false);
      assert.equal(limiter.check('user-2'), true);
      assert.equal(limiter.check('user-2'), false);
    } finally {
      limiter.stop();
    }
  });

  it('should reset bucket after window expires', async () => {
    const limiter = new RateLimiter(100, 1);
    try {
      assert.equal(limiter.check('user-1'), true);
      assert.equal(limiter.check('user-1'), false);

      await new Promise((resolve) => setTimeout(resolve, 150));

      assert.equal(limiter.check('user-1'), true);
    } finally {
      limiter.stop();
    }
  });

  it('should clean up stale buckets', async () => {
    // Use a tiny window for testing cleanup
    const limiter = new RateLimiter(50, 1);
    try {
      limiter.check('user-1');

      // @ts-expect-error - testing cleanup - accessing private member for testing
      assert.equal(limiter.buckets.size, 1);

      await new Promise((resolve) => setTimeout(resolve, 150));

      // Manual trigger cleanup since the interval is 5 mins
      // @ts-expect-error - testing cleanup
      limiter.cleanup();

      // @ts-expect-error - testing cleanup
      assert.equal(limiter.buckets.size, 0);
    } finally {
      limiter.stop();
    }
  });

  it('should evict oldest entries when maxEntries cap is reached', () => {
    const limiter = new RateLimiter(60_000, 1, 2);
    try {
      assert.equal(limiter.check('key-1'), true);
      assert.equal(limiter.check('key-2'), true);
      // Both key-1 and key-2 are exhausted
      assert.equal(limiter.isLimited('key-1'), true);
      assert.equal(limiter.isLimited('key-2'), true);

      // Adding key-3 should evict oldest entry (key-1)
      assert.equal(limiter.check('key-3'), true);
      // @ts-expect-error - testing bounded map size
      assert.equal(limiter.buckets.size, 2);
      assert.equal(limiter.isLimited('key-1'), false);
      assert.equal(limiter.isLimited('key-2'), true);
      assert.equal(limiter.isLimited('key-3'), true);
    } finally {
      limiter.stop();
    }
  });

  it('should stop its cleanup timer idempotently', () => {
    const limiter = new RateLimiter(1000, 1);
    // @ts-expect-error - verifying internal interval handle cleanup
    assert.notEqual(limiter.cleanupInterval, null);
    limiter.stop();
    // @ts-expect-error - verifying internal interval handle cleanup
    assert.equal(limiter.cleanupInterval, null);
    // Safe to call twice
    limiter.stop();
  });

  it('classifies req:2fa:* and IPv6 keys accurately in limiterCategory', () => {
    assert.equal(limiterCategory('req:2fa:1234567890'), 'get-2fa');
    assert.equal(limiterCategory('device-flow-initiate:2001:db8::1'), 'device-flow-initiate');
    assert.equal(
      limiterCategory('credential-validation-failure-check:::1'),
      'credential-validation-failure-check'
    );
    assert.equal(
      limiterCategory('resource-credential-validation-failure-check:fe80::1'),
      'resource-credential-validation-failure-check'
    );
    assert.equal(limiterCategory('user-1:res-1:get-2fa'), 'get-2fa');
    assert.equal(limiterCategory('user-1:res-1:approval-create'), 'approval-create');
    assert.equal(limiterCategory('approve-session:user-1'), 'approve-session');
    assert.equal(limiterCategory('token-poll:abc123'), 'token-poll');
    assert.equal(limiterCategory('arbitrary:secret-value'), 'unknown');
  });
});
