import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExactCapabilitySummaryDTO } from '../api/types.js';
import {
  RECENT_AUTH_WINDOW_MS,
  evaluateCapabilityGate,
  hasExactCapability,
  isApprovalAvailable,
} from './capabilities.js';
import { buildDiscordLoginUrl, sanitizeReturnTo } from './AuthContext.js';

const PROJECT_SUMMARY: ExactCapabilitySummaryDTO = {
  target: { type: 'PROJECT', id: 'proj-1' },
  decisions: [
    {
      capability: 'project.view',
      allowed: true,
      decisionCode: 'ALLOW',
      reasonCode: 'WRITER',
      authoritySources: ['PROJECT_WRITER'],
      safeExplanation: 'Project writer can view this project.',
    },
    {
      capability: 'project.delete',
      allowed: true,
      decisionCode: 'ALLOW',
      reasonCode: 'OWNER',
      authoritySources: ['PROJECT_OWNER'],
      safeExplanation: 'Project owner can delete this project.',
    },
    {
      capability: 'project.members.manage',
      allowed: false,
      decisionCode: 'DENY',
      reasonCode: 'NO_ROLE',
      authoritySources: [],
      safeExplanation: 'Only the project owner can manage members.',
    },
  ],
};

const SECRET_SUMMARY: ExactCapabilitySummaryDTO = {
  target: { type: 'SECRET', resourceId: 'res-1', key: 'STRIPE_KEY' },
  decisions: [
    {
      capability: 'secret.value.read',
      allowed: false,
      decisionCode: 'APPROVAL_REQUIRED',
      reasonCode: 'NO_ROLE',
      authoritySources: [],
      safeExplanation: 'Guardian approval is required to reveal this secret.',
    },
  ],
};

const REQUEST_SUMMARY: ExactCapabilitySummaryDTO = {
  target: { type: 'APPROVAL_REQUEST', id: 'req-self' },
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
};

describe('ExactCapabilitySummaryDTO gating', () => {
  it('enforces exact object target binding and never leaks capabilities across targets', () => {
    assert.equal(
      hasExactCapability(PROJECT_SUMMARY, 'project.view', { type: 'PROJECT', id: 'proj-1' }),
      true
    );
    assert.equal(
      hasExactCapability(PROJECT_SUMMARY, 'project.view', { type: 'PROJECT', id: 'proj-2' }),
      false
    );
    assert.equal(
      hasExactCapability(PROJECT_SUMMARY, 'project.view', { type: 'RESOURCE', id: 'proj-1' }),
      false
    );
    assert.equal(
      hasExactCapability(PROJECT_SUMMARY, 'project.members.manage', {
        type: 'PROJECT',
        id: 'proj-1',
      }),
      false
    );
  });

  it('distinguishes ALLOW, APPROVAL_REQUIRED, SELF_APPROVAL_FORBIDDEN, and DENY states', () => {
    assert.equal(
      isApprovalAvailable(SECRET_SUMMARY, 'secret.value.read', {
        type: 'SECRET',
        resourceId: 'res-1',
        key: 'STRIPE_KEY',
      }),
      true
    );

    const approvalGate = evaluateCapabilityGate(SECRET_SUMMARY, 'secret.value.read', {
      expectedTarget: { type: 'SECRET', resourceId: 'res-1', key: 'STRIPE_KEY' },
    });
    assert.equal(approvalGate.status, 'request-approval');

    const selfApprovalGate = evaluateCapabilityGate(REQUEST_SUMMARY, 'request.decide', {
      expectedTarget: { type: 'APPROVAL_REQUEST', id: 'req-self' },
    });
    assert.equal(selfApprovalGate.status, 'disabled');
    if (selfApprovalGate.status === 'disabled') {
      assert.equal(selfApprovalGate.requiresRecentAuth, false);
    }

    const deniedGate = evaluateCapabilityGate(PROJECT_SUMMARY, 'project.members.manage', {
      expectedTarget: { type: 'PROJECT', id: 'proj-1' },
    });
    assert.equal(deniedGate.status, 'hidden');
  });

  it('enforces the 5-minute recent-auth freshness window on sensitive actions', () => {
    const now = Date.parse('2026-12-24T19:00:00.000Z');
    const freshTimestamp = new Date(now - 60_000).toISOString();
    const staleTimestamp = new Date(now - RECENT_AUTH_WINDOW_MS - 1_000).toISOString();

    const freshGate = evaluateCapabilityGate(PROJECT_SUMMARY, 'project.delete', {
      expectedTarget: { type: 'PROJECT', id: 'proj-1' },
      requireRecentAuth: true,
      recentAuthAt: freshTimestamp,
      nowMs: now,
    });
    assert.equal(freshGate.status, 'allow');

    const staleGate = evaluateCapabilityGate(PROJECT_SUMMARY, 'project.delete', {
      expectedTarget: { type: 'PROJECT', id: 'proj-1' },
      requireRecentAuth: true,
      recentAuthAt: staleTimestamp,
      nowMs: now,
    });
    assert.equal(staleGate.status, 'disabled');
    if (staleGate.status === 'disabled') {
      assert.equal(staleGate.requiresRecentAuth, true);
    }
  });

  it('sanitizes returnTo paths against open redirects', () => {
    assert.equal(sanitizeReturnTo('/projects/proj-1/members'), '/projects/proj-1/members');
    assert.equal(sanitizeReturnTo('//evil.example/steal'), '/approvals');
    assert.equal(sanitizeReturnTo('https://evil.example/steal'), '/approvals');
    assert.equal(sanitizeReturnTo('/\\evil.example'), '/approvals');
    assert.equal(sanitizeReturnTo('/bad\r\npath'), '/approvals');
    assert.equal(
      buildDiscordLoginUrl('/resources/res-1/api-keys', 'recent-auth'),
      '/api/auth/discord/login?returnTo=%2Fresources%2Fres-1%2Fapi-keys&purpose=recent-auth'
    );
  });
});
