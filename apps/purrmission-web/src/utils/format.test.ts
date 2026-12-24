import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isRecord } from '../api/client.js';
import { formatTimestamp as formatVaultTimestamp } from '../api/vault.api.js';
import { formatTimestamp as formatOpsTimestamp } from '../pages/ops.helpers.js';
import { formatTimestamp } from './format.js';

describe('Shared web utility helpers', () => {
  it('formatTimestamp handles empty labels, invalid strings, and seconds option', () => {
    assert.equal(formatTimestamp(null), 'Never');
    assert.equal(formatTimestamp(undefined), 'Never');
    assert.equal(formatTimestamp(''), 'Never');
    assert.equal(formatTimestamp(null, { emptyLabel: 'Not recorded' }), 'Not recorded');
    assert.equal(formatTimestamp('not-a-timestamp'), 'not-a-timestamp');

    const iso = '2026-12-24T18:05:09.000Z';
    const withoutSeconds = formatTimestamp(iso, { includeSeconds: false });
    const withSeconds = formatTimestamp(iso, { includeSeconds: true });
    assert.ok(withoutSeconds.length > 0);
    assert.ok(withSeconds.length > 0);
    assert.notEqual(withoutSeconds, iso);
    assert.notEqual(withSeconds, iso);

    assert.equal(formatOpsTimestamp(null), 'Never');
    assert.equal(formatOpsTimestamp(iso), withoutSeconds);
    assert.equal(formatVaultTimestamp(null), 'Not recorded');
    assert.equal(formatVaultTimestamp(iso), withSeconds);
  });

  it('isRecord narrows plain objects while rejecting primitives, null, and arrays', () => {
    assert.equal(isRecord({ a: 1 }), true);
    assert.equal(isRecord({}), true);
    assert.equal(isRecord(null), false);
    assert.equal(isRecord(undefined), false);
    assert.equal(isRecord([]), false);
    assert.equal(isRecord('str'), false);
    assert.equal(isRecord(42), false);
  });
});
