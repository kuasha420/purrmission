import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApiClient } from '../api/client.js';
import type { ExactCapabilitySummaryDTO } from '../api/types.js';
import {
  TOTP_AUDIENCE_OPTIONS,
  TOTP_AUTH_FAMILY_OPTIONS,
  buildAuditQueryString,
  canExportAuditScope,
  listOwnCliTokens,
  parseOtpauthUriInput,
  queryAuditLogs,
  queryResourceAuditLogs,
  resolveAuditScopeTarget,
  sanitizeCliTokenList,
  sanitizeCliTokenMetadata,
} from '../api/vault.api.js';
import { buildDiscordLoginUrl } from '../auth/AuthContext.js';
import { RECENT_AUTH_WINDOW_MS, evaluateCapabilityGate } from '../auth/capabilities.js';
import {
  TOTP_PERIOD_SECONDS,
  computeRingDashOffset,
  formatTotpCodeDisplay,
  getTotpWindowState,
  resolveTotpExpiryMs,
  shouldWipeRevealedTotp,
} from './totp/totpTimer.js';

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('TOTP 30-second period rollover and auto-wipe', () => {
  it('aligns wall-clock timestamps to 30-second steps and triggers wipe at rollover', () => {
    const startMs = Date.parse('2026-12-24T19:00:12.000Z');
    const expiresAtMs = resolveTotpExpiryMs(startMs);
    assert.equal(expiresAtMs, Date.parse('2026-12-24T19:00:30.000Z'));

    const midWindow = getTotpWindowState(expiresAtMs, startMs, TOTP_PERIOD_SECONDS);
    assert.equal(midWindow.remainingSeconds, 18);
    assert.equal(midWindow.expired, false);
    assert.equal(shouldWipeRevealedTotp(expiresAtMs, startMs), false);
    assert.ok(midWindow.progress > 0.59 && midWindow.progress < 0.61);

    const oneSecondLeft = getTotpWindowState(
      expiresAtMs,
      Date.parse('2026-12-24T19:00:29.500Z'),
      TOTP_PERIOD_SECONDS
    );
    assert.equal(oneSecondLeft.remainingSeconds, 1);
    assert.equal(oneSecondLeft.expired, false);

    // Exactly at period rollover (0s), state marks expired and signals wipe.
    const atRollover = getTotpWindowState(expiresAtMs, expiresAtMs, TOTP_PERIOD_SECONDS);
    assert.equal(atRollover.remainingSeconds, 0);
    assert.equal(atRollover.progress, 0);
    assert.equal(atRollover.expired, true);
    assert.equal(shouldWipeRevealedTotp(expiresAtMs, expiresAtMs), true);
    assert.equal(shouldWipeRevealedTotp(expiresAtMs, expiresAtMs + 2_000), true);
  });

  it('honors server-supplied expiresAtUnix and computes SVG ring dashoffset', () => {
    const serverExpiryUnix = 1_798_138_860;
    const expiresAtMs = resolveTotpExpiryMs(0, serverExpiryUnix);
    assert.equal(expiresAtMs, serverExpiryUnix * 1000);

    const circumference = 2 * Math.PI * 26;
    assert.equal(computeRingDashOffset(1, circumference), 0);
    assert.equal(computeRingDashOffset(0, circumference), circumference);
    assert.ok(Math.abs(computeRingDashOffset(0.5, circumference) - circumference / 2) < 0.001);
    assert.equal(formatTotpCodeDisplay('482910'), '482 910');
  });

  it('parses valid otpauth TOTP URIs and rejects invalid or non-TOTP URIs', () => {
    const parsed = parseOtpauthUriInput(
      'otpauth://totp/GitHub:ops%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'
    );
    assert.deepEqual(parsed, {
      accountName: 'GitHub:ops@example.com',
      issuer: 'GitHub',
      secret: 'JBSWY3DPEHPK3PXP',
    });

    const prefixIssuer = parseOtpauthUriInput(
      'otpauth://totp/Cloudflare:admin%40example.com?secret=JBSWY3DPEHPK3PXP'
    );
    assert.deepEqual(prefixIssuer, {
      accountName: 'admin@example.com',
      issuer: 'Cloudflare',
      secret: 'JBSWY3DPEHPK3PXP',
    });

    assert.equal(parseOtpauthUriInput('otpauth://hotp/Test?secret=ABC'), null);
    assert.equal(parseOtpauthUriInput('https://example.com/totp?secret=ABC'), null);
    assert.equal(parseOtpauthUriInput('otpauth://totp/MissingSecret'), null);
  });

  it('uses canonical backend auth families and audiences for TOTP delegation consents', () => {
    assert.deepEqual([...TOTP_AUTH_FAMILY_OPTIONS], ['WEB', 'PAWTHY_CLI', 'DISCORD']);
    assert.deepEqual([...TOTP_AUDIENCE_OPTIONS], ['purrmission-web', 'cli', 'purrmission-bot']);
  });
});

describe('Recent-auth freshness gate for recovery key access', () => {
  const totpSummary: ExactCapabilitySummaryDTO = {
    target: { type: 'TOTP_ACCOUNT', id: 'totp-1' },
    decisions: [
      {
        capability: 'totp.recovery.read',
        allowed: true,
        decisionCode: 'ALLOW',
        reasonCode: 'OWNER',
        authoritySources: ['TOTP_OWNER'],
        safeExplanation: 'Personal TOTP owner may reveal recovery key with recent sign-in.',
      },
    ],
  };

  it('allows recovery key reveal within 5 minutes and blocks when stale or missing', () => {
    const nowMs = Date.parse('2026-12-24T20:00:00.000Z');
    const freshRecentAuth = new Date(nowMs - 2 * 60 * 1000).toISOString();
    const staleRecentAuth = new Date(nowMs - RECENT_AUTH_WINDOW_MS - 1_000).toISOString();

    const allowed = evaluateCapabilityGate(totpSummary, 'totp.recovery.read', {
      expectedTarget: { type: 'TOTP_ACCOUNT', id: 'totp-1' },
      requireRecentAuth: true,
      recentAuthAt: freshRecentAuth,
      nowMs,
    });
    assert.equal(allowed.status, 'allow');

    const stale = evaluateCapabilityGate(totpSummary, 'totp.recovery.read', {
      expectedTarget: { type: 'TOTP_ACCOUNT', id: 'totp-1' },
      requireRecentAuth: true,
      recentAuthAt: staleRecentAuth,
      nowMs,
    });
    assert.equal(stale.status, 'disabled');
    if (stale.status === 'disabled') {
      assert.equal(stale.requiresRecentAuth, true);
    }

    const missing = evaluateCapabilityGate(totpSummary, 'totp.recovery.read', {
      expectedTarget: { type: 'TOTP_ACCOUNT', id: 'totp-1' },
      requireRecentAuth: true,
      recentAuthAt: null,
      nowMs,
    });
    assert.equal(missing.status, 'disabled');
    if (missing.status === 'disabled') {
      assert.equal(missing.requiresRecentAuth, true);
    }

    // Exact-target binding prevents cross-account leakage.
    const wrongAccount = evaluateCapabilityGate(totpSummary, 'totp.recovery.read', {
      expectedTarget: { type: 'TOTP_ACCOUNT', id: 'totp-2' },
      requireRecentAuth: true,
      recentAuthAt: freshRecentAuth,
      nowMs,
    });
    assert.equal(wrongAccount.status, 'hidden');

    assert.equal(
      buildDiscordLoginUrl('/totp/totp-1', 'recent-auth'),
      '/api/auth/discord/login?returnTo=%2Ftotp%2Ftotp-1&purpose=recent-auth'
    );
  });
});

describe('Audit scope filtering and export capability gating', () => {
  it('builds scoped query strings and forwards filters to audit endpoints', async () => {
    const qs = buildAuditQueryString({
      scope: 'project',
      projectId: 'proj-42',
      eventFamily: 'TOTP_LIFECYCLE',
      decisionCode: 'DENY',
      correlationId: 'corr-abc-123',
      limit: 50,
      cursor: 'cursor-next',
    });
    assert.equal(
      qs,
      '?scope=project&projectId=proj-42&eventFamily=TOTP_LIFECYCLE&decisionCode=DENY&correlationId=corr-abc-123&limit=50&cursor=cursor-next'
    );

    const requestedUrls: string[] = [];
    const api = createApiClient({
      fetchImpl: async (input) => {
        requestedUrls.push(String(input));
        return createJsonResponse({
          items: [],
          nextCursor: null,
          projection: 'FULL',
        });
      },
    });

    await queryAuditLogs(api, {
      scope: 'resource',
      resourceId: 'res-99',
      eventFamily: 'AUTHORIZATION',
      correlationId: 'corr-99',
    });
    await queryResourceAuditLogs(api, 'res-99', {
      decisionCode: 'APPROVAL_REQUIRED',
      limit: 25,
    });

    assert.equal(
      requestedUrls[0],
      '/api/audit?scope=resource&resourceId=res-99&eventFamily=AUTHORIZATION&correlationId=corr-99'
    );
    assert.equal(
      requestedUrls[1],
      '/api/resources/res-99/audit?decisionCode=APPROVAL_REQUIRED&limit=25'
    );
  });

  it('strictly gates audit export on exact active scope target', () => {
    const projectTarget = resolveAuditScopeTarget('project', 'proj-1', 'user-1');
    const otherProjectTarget = resolveAuditScopeTarget('project', 'proj-2', 'user-1');
    const resourceTarget = resolveAuditScopeTarget('resource', 'proj-1', 'user-1');
    const ownTarget = resolveAuditScopeTarget('own', '', 'user-1');

    assert.deepEqual(projectTarget, { type: 'PROJECT', id: 'proj-1' });
    assert.deepEqual(ownTarget, { type: 'SUBJECT', id: 'user-1' });
    assert.equal(resolveAuditScopeTarget('project', '   ', 'user-1'), null);

    const projectExportSummary: ExactCapabilitySummaryDTO = {
      target: { type: 'PROJECT', id: 'proj-1' },
      decisions: [
        {
          capability: 'audit.export',
          allowed: true,
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['PROJECT_OWNER'],
          safeExplanation: 'Project owner may export project audit logs.',
        },
      ],
    };

    const deniedSummary: ExactCapabilitySummaryDTO = {
      target: { type: 'PROJECT', id: 'proj-1' },
      decisions: [
        {
          capability: 'audit.export',
          allowed: false,
          decisionCode: 'DENY',
          reasonCode: 'WRITER',
          authoritySources: ['PROJECT_WRITER'],
          safeExplanation: 'Audit export requires owner authority.',
        },
      ],
    };

    assert.equal(canExportAuditScope(projectExportSummary, projectTarget), true);
    assert.equal(canExportAuditScope(projectExportSummary, otherProjectTarget), false);
    assert.equal(canExportAuditScope(projectExportSummary, resourceTarget), false);
    assert.equal(canExportAuditScope(deniedSummary, projectTarget), false);
    assert.equal(canExportAuditScope(null, projectTarget), false);
  });
});

describe('CLI token metadata sanitization', () => {
  it('strips plaintext, prefix, digest, and unknown secret fields from CLI token records', async () => {
    const unsafeRecord = {
      id: 'cred-1',
      name: 'Workstation Pawthy',
      createdAt: '2026-12-20T10:00:00.000Z',
      expiresAt: '2027-03-20T10:00:00.000Z',
      lastUsedAt: '2026-12-24T18:00:00.000Z',
      revokedAt: null,
      revokedReason: null,
      plaintext: 'paw_secret_plaintext_value',
      token: 'paw_secret_plaintext_value',
      prefix: 'paw_secret_p',
      digest: 'deadbeef0123456789',
      digestKeyId: 'k1',
      hash: 'sha256:abcdef',
      secret: 'raw-secret',
    };

    const sanitized = sanitizeCliTokenMetadata(unsafeRecord);
    assert.ok(sanitized !== null);
    assert.deepEqual(sanitized, {
      id: 'cred-1',
      name: 'Workstation Pawthy',
      createdAt: '2026-12-20T10:00:00.000Z',
      expiresAt: '2027-03-20T10:00:00.000Z',
      lastUsedAt: '2026-12-24T18:00:00.000Z',
      revokedAt: null,
      revokedReason: null,
    });

    const recordKeys = Object.keys(sanitized);
    for (const forbidden of [
      'plaintext',
      'token',
      'prefix',
      'digest',
      'digestKeyId',
      'hash',
      'secret',
    ]) {
      assert.equal(recordKeys.includes(forbidden), false);
    }

    assert.equal(sanitizeCliTokenMetadata({ name: 'missing-id' }), null);
    assert.equal(sanitizeCliTokenList([unsafeRecord, { invalid: true }]).length, 1);

    const api = createApiClient({
      fetchImpl: async () => createJsonResponse([unsafeRecord]),
    });
    const inventory = await listOwnCliTokens(api);
    assert.equal(inventory.items.length, 1);
    assert.equal('digest' in inventory.items[0], false);
    assert.equal('prefix' in inventory.items[0], false);
    assert.equal('plaintext' in inventory.items[0], false);
  });
});
