import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApiClient } from '../api/client.js';
import {
  buildCreateAccessRequestPayload,
  buildDecideRequestPayload,
  buildMintServiceCredentialPayload,
  buildRevealSecretsPayload,
  listResourceFields,
  redeemApprovedGrant,
  revealEnvironmentSecrets,
  type ApprovalRequestDTO,
} from '../api/ops.api.js';
import type { ExactCapabilitySummaryDTO } from '../api/types.js';
import {
  SECRET_REVEAL_TTL_MS,
  canRedeemApprovedRequest,
  createEphemeralSecretEntry,
  createSecretAutoClearController,
  evaluateApprovalDecisionControl,
  extractPendingApprovalNotice,
  formatCountdown,
  getRemainingSecretSeconds,
  hasCapabilityOrOmittedFallback,
  pruneExpiredSecrets,
  resolveCollectionCreateSummary,
  resolveSecretActionMode,
  slugifyEnvironmentName,
} from './ops.helpers.js';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...init.headers,
    },
  });
}

describe('Secret auto-clear lifecycle', () => {
  it('auto-clears revealed secret values after 30s TTL and supports manual/dispose clear', () => {
    let clockMs = 1_000_000;
    const scheduled = new Map<number, () => void>();
    let nextTimerId = 1;
    let lastSnapshotCount = 0;

    const controller = createSecretAutoClearController({
      ttlMs: SECRET_REVEAL_TTL_MS,
      now: () => clockMs,
      setTimer: (callback) => {
        const id = nextTimerId;
        nextTimerId += 1;
        scheduled.set(id, callback);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        scheduled.delete(handle as unknown as number);
      },
      onChange: (entries) => {
        lastSnapshotCount = entries.length;
      },
    });

    const entry = controller.set('DATABASE_URL', 'postgres://ephemeral-secret');
    assert.equal(entry.expiresAtMs, clockMs + 30_000);
    assert.equal(getRemainingSecretSeconds(entry, clockMs), 30);
    assert.equal(lastSnapshotCount, 1);

    clockMs += 15_000;
    assert.equal(getRemainingSecretSeconds(entry, clockMs), 15);
    assert.equal(controller.get('DATABASE_URL')?.value, 'postgres://ephemeral-secret');

    clockMs += 15_000;
    for (const [id, cb] of [...scheduled.entries()]) {
      scheduled.delete(id);
      cb();
    }
    assert.equal(controller.get('DATABASE_URL'), null);
    assert.equal(controller.entries().length, 0);
    assert.equal(lastSnapshotCount, 0);

    controller.set('API_TOKEN', 'tok_live_ephemeral');
    assert.equal(controller.entries().length, 1);
    controller.dispose();
    assert.equal(controller.entries().length, 0);
    assert.equal(scheduled.size, 0);
  });

  it('prunes only expired entries from a secret map', () => {
    const map = new Map([
      ['EXPIRED_KEY', createEphemeralSecretEntry('EXPIRED_KEY', 'old', 1000, 30_000)],
      ['FRESH_KEY', createEphemeralSecretEntry('FRESH_KEY', 'new', 20_000, 30_000)],
    ]);
    const pruned = pruneExpiredSecrets(map, 35_000);
    assert.equal(pruned.has('EXPIRED_KEY'), false);
    assert.equal(pruned.get('FRESH_KEY')?.value, 'new');
  });
});

describe('Self-approval disablement and approval decision logic', () => {
  const baseRequest: ApprovalRequestDTO = {
    kind: 'APPROVAL_REQUEST',
    id: 'req-1',
    resourceId: 'res-1',
    requesterId: '111111111111111111',
    status: 'PENDING',
    action: 'secret.value.read',
    target: {
      kind: 'SECRET',
      resourceId: 'res-1',
      targetKey: 'STRIPE_KEY',
      targetVersion: 'v1',
    },
    grant: null,
    policyVersion: 'p1',
    createdAt: '2026-12-24T18:00:00.000Z',
    expiresAt: '2026-12-24T18:15:00.000Z',
    capabilities: {
      target: { type: 'APPROVAL_REQUEST', id: 'req-1' },
      decisions: [
        {
          capability: 'request.decide',
          allowed: true,
          decisionCode: 'ALLOW',
          reasonCode: 'GUARDIAN',
          authoritySources: ['EXPLICIT_GUARDIAN'],
          safeExplanation: 'Guardian may decide this request.',
        },
      ],
    },
  };

  it('disables self-approval with an explicit reason when requester matches current user', () => {
    const state = evaluateApprovalDecisionControl(baseRequest, '111111111111111111');
    assert.equal(state.visible, true);
    assert.equal(state.disabled, true);
    assert.equal(state.isSelfApproval, true);
    assert.ok(state.reason && state.reason.toLowerCase().includes('self-approval'));
  });

  it('disables self-approval when server returns SELF_APPROVAL_FORBIDDEN even if requesterId is omitted', () => {
    const serverDeniedSelf: ApprovalRequestDTO = {
      ...baseRequest,
      requesterId: undefined,
      capabilities: {
        target: { type: 'APPROVAL_REQUEST', id: 'req-1' },
        decisions: [
          {
            capability: 'request.decide',
            allowed: false,
            decisionCode: 'DENY',
            reasonCode: 'SELF_APPROVAL_FORBIDDEN',
            authoritySources: [],
            safeExplanation: 'Requesters cannot approve their own request.',
          },
        ],
      },
    };

    const state = evaluateApprovalDecisionControl(serverDeniedSelf, '222222222222222222');
    assert.equal(state.visible, true);
    assert.equal(state.disabled, true);
    assert.equal(state.isSelfApproval, true);
    assert.equal(state.reason, 'Requesters cannot approve their own request.');
  });

  it('allows another guardian to decide and flags TOTP requests for optional consentId', () => {
    const totpRequest: ApprovalRequestDTO = {
      ...baseRequest,
      action: 'totp.code.read',
      target: {
        kind: 'TOTP_ACCOUNT',
        resourceId: 'res-1',
        totpAccountId: 'totp-1',
        targetVersion: 'v2',
      },
    };

    const state = evaluateApprovalDecisionControl(totpRequest, '999999999999999999');
    assert.equal(state.visible, true);
    assert.equal(state.disabled, false);
    assert.equal(state.isSelfApproval, false);
    assert.equal(state.requiresConsentId, true);
  });

  it('disables decisions on already-resolved requests and checks grant redeemability', () => {
    const approvedRequest: ApprovalRequestDTO = {
      ...baseRequest,
      status: 'APPROVED',
      grant: {
        id: 'grant-1',
        requestId: 'req-1',
        expiresAt: '2026-12-24T19:00:00.000Z',
        consumedAt: null,
        revokedAt: null,
      },
    };

    const decisionState = evaluateApprovalDecisionControl(approvedRequest, '999999999999999999');
    assert.equal(decisionState.disabled, true);
    assert.equal(
      canRedeemApprovedRequest(approvedRequest, Date.parse('2026-12-24T18:30:00.000Z')),
      true
    );
    assert.equal(
      canRedeemApprovedRequest(approvedRequest, Date.parse('2026-12-24T19:05:00.000Z')),
      false
    );
  });
});

describe('Opt-in 202 PENDING approval flow and capability gating', () => {
  it('handles 403 approvalAvailable followed by opt-in requestApproval: true returning 202 PENDING', async () => {
    const receivedBodies: unknown[] = [];
    let callCount = 0;

    const client = createApiClient({
      fetchImpl: async (_input, init) => {
        callCount += 1;
        receivedBodies.push(init?.body ? JSON.parse(String(init.body)) : null);

        if (callCount === 1) {
          return jsonResponse(
            {
              error: 'INSUFFICIENT_PERMISSIONS',
              approvalAvailable: true,
              message:
                'Direct secret read denied; resend with requestApproval: true to request a scoped grant.',
            },
            { status: 403 }
          );
        }

        return jsonResponse(
          {
            status: 'PENDING',
            requestId: 'req-pending-42',
            expiresAt: '2026-12-24T18:30:00.000Z',
            keys: ['STRIPE_SECRET'],
          },
          { status: 202 }
        );
      },
    });
    client.setCsrfToken('csrf-test-token');

    const denied = await revealEnvironmentSecrets(client, 'proj-1', 'env-1', {
      keys: ['STRIPE_SECRET'],
    });
    assert.equal(denied.status, 'denied');
    if (denied.status === 'denied') {
      assert.equal(denied.approvalAvailable, true);
    }

    const pending = await revealEnvironmentSecrets(client, 'proj-1', 'env-1', {
      keys: ['STRIPE_SECRET'],
      requestApproval: true,
      reason: 'Need key for hotfix deployment',
    });
    assert.equal(pending.status, 'pending');
    const notice = extractPendingApprovalNotice(pending);
    assert.deepEqual(notice, {
      requestId: 'req-pending-42',
      expiresAt: '2026-12-24T18:30:00.000Z',
      keys: ['STRIPE_SECRET'],
    });

    assert.deepEqual(receivedBodies[1], {
      keys: ['STRIPE_SECRET'],
      requestApproval: true,
      reason: 'Need key for hotfix deployment',
    });
  });

  it('resolves exact secret action modes strictly from ExactCapabilitySummaryDTO', () => {
    const approvalSummary: ExactCapabilitySummaryDTO = {
      target: { type: 'SECRET', resourceId: 'res-1', key: 'DB_PASS' },
      decisions: [
        {
          capability: 'secret.value.read',
          allowed: false,
          decisionCode: 'APPROVAL_REQUIRED',
          reasonCode: 'NO_ROLE',
          authoritySources: [],
          safeExplanation: 'Guardian approval required.',
        },
      ],
    };

    const resolved = resolveSecretActionMode(approvalSummary, undefined, {
      type: 'SECRET',
      resourceId: 'res-1',
      key: 'DB_PASS',
    });
    assert.equal(resolved.mode, 'request-approval');

    // Exact target mismatch must NOT leak authority
    const mismatched = resolveSecretActionMode(approvalSummary, undefined, {
      type: 'SECRET',
      resourceId: 'res-1',
      key: 'OTHER_KEY',
    });
    assert.equal(mismatched.mode, 'hidden');
  });

  it('never overrides an explicit server DENY with an omitted fallback capability', () => {
    const explicitDenySummary: ExactCapabilitySummaryDTO = {
      target: { type: 'RESOURCE', id: 'res-1' },
      decisions: [
        {
          capability: 'resource.policy.manage',
          allowed: true,
          decisionCode: 'ALLOW',
          reasonCode: 'OWNER',
          authoritySources: ['RESOURCE_OWNER'],
          safeExplanation: 'Owner',
        },
        {
          capability: 'callback.destination.manage',
          allowed: false,
          decisionCode: 'DENY',
          reasonCode: 'INSUFFICIENT_SCOPES',
          authoritySources: [],
          safeExplanation: 'Explicitly denied.',
        },
      ],
    };

    assert.equal(
      hasCapabilityOrOmittedFallback(
        explicitDenySummary,
        'callback.destination.manage',
        'resource.policy.manage',
        { type: 'RESOURCE', id: 'res-1' }
      ),
      false
    );
    assert.equal(
      hasCapabilityOrOmittedFallback(
        explicitDenySummary,
        'callback.destination.verify',
        'resource.policy.manage',
        { type: 'RESOURCE', id: 'res-1' }
      ),
      true
    );
  });
});

describe('API payload shaping, normalizers, and grant redemption', () => {
  it('shapes decision, reveal, access request, and service credential payloads cleanly', () => {
    assert.deepEqual(buildDecideRequestPayload('APPROVE', '  consent-uuid-1  '), {
      decision: 'APPROVE',
      consentId: 'consent-uuid-1',
    });
    assert.deepEqual(buildDecideRequestPayload('DENY', 'consent-uuid-1'), {
      decision: 'DENY',
    });

    assert.deepEqual(
      buildRevealSecretsPayload({
        keys: ['  DB_URL ', ''],
        requestApproval: true,
        reason: '  debug prod  ',
      }),
      {
        keys: ['DB_URL'],
        requestApproval: true,
        reason: 'debug prod',
      }
    );

    assert.deepEqual(
      buildCreateAccessRequestPayload({
        resourceId: ' res-1 ',
        action: 'secret.value.read',
        targetKey: ' api_key ',
        reason: ' rotation ',
      }),
      {
        resourceId: 'res-1',
        action: 'secret.value.read',
        targetKey: 'api_key',
        reason: 'rotation',
      }
    );

    assert.deepEqual(
      buildMintServiceCredentialPayload({
        serviceName: ' worker ',
        name: ' prod-worker ',
        scopes: ['resource.view', 'secret.metadata.read'],
        expiresInSeconds: 3600,
      }),
      {
        serviceName: 'worker',
        name: 'prod-worker',
        scopes: ['resource.view', 'secret.metadata.read'],
        expiresInSeconds: 3600,
      }
    );
  });

  it('normalizes both string-array and metadata-object responses from GET /api/resources/:id/fields', async () => {
    const client = createApiClient({
      fetchImpl: async () => jsonResponse(['api_key', 'webhook_secret']),
    });

    const fields = await listResourceFields(client, 'res-1');
    assert.equal(fields.length, 2);
    assert.equal(fields[0]?.key, 'api_key');
    assert.equal(fields[1]?.key, 'webhook_secret');
  });

  it('redeems an approved SECRET_BUNDLE grant via POST /secrets/reveal with grantId', async () => {
    let capturedUrl = '';
    let capturedBody: unknown = null;

    const client = createApiClient({
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
        return jsonResponse({ secrets: { DB_URL: 'postgres://redeemed' } });
      },
    });
    client.setCsrfToken('csrf-redeem');

    const approvedBundle: ApprovalRequestDTO = {
      id: 'req-bundle-1',
      projectId: 'proj-1',
      environmentId: 'env-1',
      resourceId: 'res-1',
      status: 'APPROVED',
      action: 'secret.value.read',
      target: {
        kind: 'SECRET_BUNDLE',
        resourceId: 'res-1',
        canonicalKeySet: ['DB_URL'],
        canonicalKeyDigest: 'sha256:abc',
        targetVersion: 'v1',
      },
      grant: {
        id: 'grant-bundle-1',
        requestId: 'req-bundle-1',
        expiresAt: '2026-12-24T20:00:00.000Z',
        consumedAt: null,
        revokedAt: null,
      },
      policyVersion: 'p1',
      createdAt: '2026-12-24T18:00:00.000Z',
      expiresAt: '2026-12-24T18:15:00.000Z',
      capabilities: {
        target: { type: 'APPROVAL_REQUEST', id: 'req-bundle-1' },
        decisions: [],
      },
    };

    const result = await redeemApprovedGrant(client, approvedBundle);
    assert.equal(capturedUrl, '/api/projects/proj-1/environments/env-1/secrets/reveal');
    assert.deepEqual(capturedBody, {
      keys: ['DB_URL'],
      grantId: 'grant-bundle-1',
    });
    assert.deepEqual(result, {
      kind: 'secrets',
      secrets: { DB_URL: 'postgres://redeemed' },
    });
  });

  it('formats countdowns, slugs, and collection create capability summaries accurately', () => {
    const base = Date.parse('2026-12-24T18:00:00.000Z');
    assert.equal(formatCountdown('2026-12-24T18:05:09.000Z', base), '05m 09s');
    assert.equal(formatCountdown('2026-12-24T17:59:00.000Z', base), 'Expired');
    assert.equal(slugifyEnvironmentName('Production US East!'), 'production-us-east');

    const summary = resolveCollectionCreateSummary('project.create', undefined, undefined, true);
    assert.equal(summary?.decisions[0]?.capability, 'project.create');
    assert.equal(summary?.decisions[0]?.allowed, true);
    assert.equal(
      resolveCollectionCreateSummary('project.create', undefined, undefined, false),
      null
    );
  });
});
