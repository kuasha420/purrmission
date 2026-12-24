import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { loadAuditSecurityConfig } from './auditSecurity.js';

const original = {
  audit: process.env.AUDIT_INTEGRITY_KEY,
  outbox: process.env.OUTBOX_INTEGRITY_KEY,
  retention: process.env.AUDIT_RETENTION_DAYS,
  nodeEnv: process.env.NODE_ENV,
};

afterEach(() => {
  if (original.audit === undefined) delete process.env.AUDIT_INTEGRITY_KEY;
  else process.env.AUDIT_INTEGRITY_KEY = original.audit;
  if (original.outbox === undefined) delete process.env.OUTBOX_INTEGRITY_KEY;
  else process.env.OUTBOX_INTEGRITY_KEY = original.outbox;
  if (original.retention === undefined) delete process.env.AUDIT_RETENTION_DAYS;
  else process.env.AUDIT_RETENTION_DAYS = original.retention;
  if (original.nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = original.nodeEnv;
});

describe('audit security configuration', () => {
  it('requires valid purpose-separated integrity keys', () => {
    delete process.env.AUDIT_RETENTION_DAYS;
    delete process.env.NODE_ENV;
    process.env.AUDIT_INTEGRITY_KEY = 'aa'.repeat(32);
    process.env.OUTBOX_INTEGRITY_KEY = 'aa'.repeat(32);
    assert.throws(() => loadAuditSecurityConfig(), /purpose-separated/);

    process.env.OUTBOX_INTEGRITY_KEY = 'bb'.repeat(32);
    const config = loadAuditSecurityConfig();
    assert.equal(config.auditIntegrityKey.length, 32);
    assert.equal(config.outboxIntegrityKey.length, 32);
    assert.equal(config.retentionDays, 365);
  });

  it('fails closed in production when AUDIT_RETENTION_DAYS is unset or empty', () => {
    process.env.NODE_ENV = 'production';
    process.env.AUDIT_INTEGRITY_KEY = 'aa'.repeat(32);
    process.env.OUTBOX_INTEGRITY_KEY = 'bb'.repeat(32);

    delete process.env.AUDIT_RETENTION_DAYS;
    assert.throws(
      () => loadAuditSecurityConfig(),
      /AUDIT_RETENTION_DAYS is required in production/
    );

    process.env.AUDIT_RETENTION_DAYS = '   ';
    assert.throws(
      () => loadAuditSecurityConfig(),
      /AUDIT_RETENTION_DAYS is required in production/
    );

    process.env.AUDIT_RETENTION_DAYS = '90';
    const config = loadAuditSecurityConfig();
    assert.equal(config.retentionDays, 90);
  });
});
