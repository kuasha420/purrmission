import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { ButtonInteraction, ChatInputCommandInteraction, Client } from 'discord.js';
import {
  ApprovalEventBroker,
  isTerminalApprovalStatus,
  sanitizeApprovalEvent,
  SubscriberLimitError,
  type ApprovalEvent,
} from './approval-events.js';
import { createInMemoryRepositories } from '../repositories.mock.js';
import { createServices } from '../services.js';
import { createDiscordPrincipal } from '../principal.js';
import { handleApprovalButton } from '../../discord/interactions/approvalButtons.js';
import { handleDecisionCommand } from '../../discord/commands/decision.js';

const EXPECTED_EVENT_KEYS = [
  'action',
  'eventType',
  'requestId',
  'requesterId',
  'resourceId',
  'status',
  'updatedAt',
];

function makeEvent(overrides: Partial<ApprovalEvent> = {}): ApprovalEvent {
  return {
    requestId: 'req-1',
    resourceId: 'res-1',
    status: 'PENDING',
    action: 'secret.value.read',
    requesterId: 'user-requester',
    updatedAt: '2026-12-25T00:00:00.000Z',
    eventType: 'REQUEST_CREATED',
    ...overrides,
  };
}

describe('ApprovalEventBroker', () => {
  it('classifies terminal vs non-terminal approval statuses accurately', () => {
    assert.strictEqual(isTerminalApprovalStatus('PENDING'), false);
    assert.strictEqual(isTerminalApprovalStatus('APPROVED'), true);
    assert.strictEqual(isTerminalApprovalStatus('DENIED'), true);
    assert.strictEqual(isTerminalApprovalStatus('EXPIRED'), true);
    assert.strictEqual(isTerminalApprovalStatus('CANCELLED'), true);
  });

  it('strips non-whitelisted fields (secrets, grants, tokens, TOTP codes) and freezes payloads', () => {
    const poisoned = {
      ...makeEvent({ status: 'APPROVED', eventType: 'REQUEST_APPROVED' }),
      grantId: 'grant-secret-id',
      secret: 'super-secret-value',
      totpCode: '123456',
      token: 'pawthy-bearer-token',
      context: { secretKey: 'leaked' },
    } as unknown as ApprovalEvent;

    const sanitized = sanitizeApprovalEvent(poisoned);
    assert.deepStrictEqual(Object.keys(sanitized).sort(), EXPECTED_EVENT_KEYS);
    assert.strictEqual(Object.isFrozen(sanitized), true);

    const broker = new ApprovalEventBroker();
    const received: ApprovalEvent[] = [];
    broker.subscribeRequest('req-1', (ev) => {
      received.push(ev);
    });
    broker.publish(poisoned);

    assert.strictEqual(received.length, 1);
    assert.deepStrictEqual(Object.keys(received[0]).sort(), EXPECTED_EVENT_KEYS);
    assert.strictEqual('grantId' in received[0], false);
    assert.strictEqual('secret' in received[0], false);
    assert.strictEqual('totpCode' in received[0], false);
    assert.strictEqual('token' in received[0], false);
  });

  it('routes request-specific events accurately and delivers all events to global subscribers', () => {
    const broker = new ApprovalEventBroker();
    const req1Events: ApprovalEvent[] = [];
    const req2Events: ApprovalEvent[] = [];
    const allEvents: ApprovalEvent[] = [];

    const unsub1 = broker.subscribeRequest('req-1', (e) => {
      req1Events.push(e);
    });
    const unsub2 = broker.subscribeRequest('req-2', (e) => {
      req2Events.push(e);
    });
    const unsubAll = broker.subscribeAll((e) => {
      allEvents.push(e);
    });

    broker.publish(makeEvent({ requestId: 'req-1', eventType: 'REQUEST_CREATED' }));
    broker.publish(
      makeEvent({ requestId: 'req-2', status: 'APPROVED', eventType: 'REQUEST_APPROVED' })
    );

    assert.strictEqual(req1Events.length, 1);
    assert.strictEqual(req1Events[0].requestId, 'req-1');
    assert.strictEqual(req2Events.length, 1);
    assert.strictEqual(req2Events[0].requestId, 'req-2');
    assert.strictEqual(allEvents.length, 2);

    // Idempotent unsubscribe cleans up counts and buckets
    unsub1();
    unsub1();
    assert.strictEqual(broker.getRequestSubscriberCount('req-1'), 0);
    assert.strictEqual(broker.getSubscriberCount(), 2);

    unsub2();
    unsubAll();
    assert.strictEqual(broker.getSubscriberCount(), 0);
  });

  it('enforces bounded total, per-request, and per-actor subscriber limits (PSL-INV-008)', () => {
    assert.throws(() => new ApprovalEventBroker({ maxTotalSubscribers: 0 }), RangeError);
    assert.throws(() => new ApprovalEventBroker({ maxSubscribersPerRequest: -1 }), RangeError);
    assert.throws(() => new ApprovalEventBroker({ maxSubscribersPerActor: 0 }), RangeError);

    const broker = new ApprovalEventBroker({
      maxTotalSubscribers: 3,
      maxSubscribersPerRequest: 2,
    });

    const u1 = broker.subscribeRequest('req-1', () => {});
    const u2 = broker.subscribeRequest('req-1', () => {});

    // 3rd subscriber on same request hits per-request limit
    assert.throws(
      () => broker.subscribeRequest('req-1', () => {}),
      (err: unknown) => err instanceof SubscriberLimitError
    );

    // Global subscriber succeeds (total = 3)
    const uAll = broker.subscribeAll(() => {});
    assert.strictEqual(broker.getSubscriberCount(), 3);

    // Any further subscription hits total limit
    assert.throws(
      () => broker.subscribeRequest('req-2', () => {}),
      (err: unknown) => err instanceof SubscriberLimitError
    );
    assert.throws(
      () => broker.subscribeAll(() => {}),
      (err: unknown) => err instanceof SubscriberLimitError
    );

    // Unsubscribing frees slots immediately
    u1();
    assert.strictEqual(broker.getSubscriberCount(), 2);
    const u3 = broker.subscribeRequest('req-1', () => {});
    assert.strictEqual(broker.getRequestSubscriberCount('req-1'), 2);
    assert.strictEqual(broker.getSubscriberCount(), 3);

    u2();
    u3();
    uAll();
    assert.strictEqual(broker.getSubscriberCount(), 0);

    // Per-actor cap prevents one principal from exhausting the global broker
    const actorBroker = new ApprovalEventBroker({
      maxTotalSubscribers: 10,
      maxSubscribersPerRequest: 10,
      maxSubscribersPerActor: 2,
    });
    const a1 = actorBroker.subscribeRequest('req-a', () => {}, 'actor-1');
    const a2 = actorBroker.subscribeAll(() => {}, 'actor-1');
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-1'), 2);

    assert.throws(
      () => actorBroker.subscribeRequest('req-b', () => {}, 'actor-1'),
      (err: unknown) => err instanceof SubscriberLimitError
    );
    assert.throws(
      () => actorBroker.subscribeAll(() => {}, 'actor-1'),
      (err: unknown) => err instanceof SubscriberLimitError
    );

    // A different actor can still subscribe
    const b1 = actorBroker.subscribeAll(() => {}, 'actor-2');
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-2'), 1);

    // Idempotent unsubscribe releases actor-1 capacity
    a1();
    a1();
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-1'), 1);
    const a3 = actorBroker.subscribeRequest('req-b', () => {}, 'actor-1');
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-1'), 2);

    a2();
    a3();
    b1();
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-1'), 0);
    assert.strictEqual(actorBroker.getActorSubscriberCount('actor-2'), 0);
    assert.strictEqual(actorBroker.getSubscriberCount(), 0);
  });

  it('isolates synchronous and asynchronous subscriber errors', async () => {
    const broker = new ApprovalEventBroker();
    const received: ApprovalEvent[] = [];

    broker.subscribeRequest('req-1', () => {
      throw new Error('sync boom');
    });
    broker.subscribeRequest('req-1', async () => {
      throw new Error('async boom');
    });
    broker.subscribeRequest('req-1', (event) => {
      received.push(event);
    });

    broker.publish(makeEvent({ requestId: 'req-1' }));
    // Allow microtasks from async rejection handler to settle
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].requestId, 'req-1');
  });

  it('emits metadata-only lifecycle events from ApprovalService after DB commits', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });

    const ownerPrincipal = createDiscordPrincipal('owner-1');
    const guardianPrincipal = createDiscordPrincipal('guardian-1');
    const requesterPrincipal = createDiscordPrincipal('requester-1');

    const createdRes = await services.resource.createResource('Prod Vault', ownerPrincipal);
    const resourceId = createdRes.resource.id;

    await repositories.guardians.add({
      resourceId,
      discordUserId: guardianPrincipal.subjectId,
      role: 'GUARDIAN',
    });
    await repositories.resourceFields.create({
      resourceId,
      name: 'DB_PASSWORD',
      value: 'top-secret-password-value',
    });

    const events: ApprovalEvent[] = [];
    services.approval.events.subscribeAll((ev) => {
      events.push(ev);
    });

    // 1. Create -> REQUEST_CREATED
    const req1 = await services.approval.createApprovalRequest({
      resourceId,
      principal: requesterPrincipal,
      action: 'secret.value.read',
      targetKey: 'DB_PASSWORD',
      reason: 'Deploy check',
    });
    assert.ok(req1.success && req1.request);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].eventType, 'REQUEST_CREATED');
    assert.strictEqual(events[0].status, 'PENDING');
    assert.strictEqual(events[0].requestId, req1.request.id);
    assert.strictEqual(events[0].resourceId, resourceId);
    assert.strictEqual(events[0].requesterId, requesterPrincipal.subjectId);
    assert.deepStrictEqual(Object.keys(events[0]).sort(), EXPECTED_EVENT_KEYS);

    // 2. Unauthorized self-approval -> emits NO event
    const selfDecision = await services.approval.recordDecision(
      req1.request.id,
      'APPROVE',
      requesterPrincipal
    );
    assert.strictEqual(selfDecision.success, false);
    assert.strictEqual(events.length, 1);

    // 3. Guardian approves -> REQUEST_APPROVED (without grantId or secret value)
    const approveRes = await services.approval.recordDecision(
      req1.request.id,
      'APPROVE',
      guardianPrincipal
    );
    assert.strictEqual(approveRes.success, true);
    assert.ok(approveRes.grant);
    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[1].eventType, 'REQUEST_APPROVED');
    assert.strictEqual(events[1].status, 'APPROVED');
    assert.deepStrictEqual(Object.keys(events[1]).sort(), EXPECTED_EVENT_KEYS);
    assert.strictEqual(JSON.stringify(events[1]).includes(approveRes.grant.id), false);
    assert.strictEqual(JSON.stringify(events[1]).includes('top-secret-password-value'), false);

    // 4. Create + Deny -> REQUEST_DENIED
    await repositories.resourceFields.create({
      resourceId,
      name: 'API_SECRET',
      value: 'another-secret',
    });
    const req2 = await services.approval.createApprovalRequest({
      resourceId,
      principal: requesterPrincipal,
      action: 'secret.value.read',
      targetKey: 'API_SECRET',
    });
    assert.ok(req2.success && req2.request);
    const denyRes = await services.approval.recordDecision(
      req2.request.id,
      'DENY',
      guardianPrincipal
    );
    assert.strictEqual(denyRes.success, true);
    assert.strictEqual(events[events.length - 1].eventType, 'REQUEST_DENIED');
    assert.strictEqual(events[events.length - 1].status, 'DENIED');

    // 5. Create + Cancel -> REQUEST_CANCELLED
    const req3 = await services.approval.createApprovalRequest({
      resourceId,
      principal: requesterPrincipal,
      action: 'secret.value.read',
      targetKey: 'API_SECRET',
    });
    assert.ok(req3.success && req3.request);
    const cancelRes = await services.approval.cancelApprovalRequest(
      req3.request.id,
      requesterPrincipal
    );
    assert.strictEqual(cancelRes.success, true);
    assert.strictEqual(events[events.length - 1].eventType, 'REQUEST_CANCELLED');
    assert.strictEqual(events[events.length - 1].status, 'CANCELLED');

    // 6. Expired request decision -> REQUEST_EXPIRED
    const expiredReq = await repositories.approvalRequests.create({
      id: 'req-expired-test',
      resourceId,
      status: 'PENDING',
      requesterId: requesterPrincipal.subjectId,
      requesterType: requesterPrincipal.type,
      authKind: requesterPrincipal.authKind,
      authFamily: 'DISCORD',
      audience: 'purrmission-bot',
      action: 'secret.value.read',
      targetType: 'SECRET',
      targetKey: 'API_SECRET',
      targetVersion: 'v1',
      policyVersion: 'p1',
      constraints: null,
      deliveryState: 'PENDING',
      expiresAt: new Date(Date.now() - 1_000),
    });
    const expDecision = await services.approval.recordDecision(
      expiredReq.id,
      'APPROVE',
      guardianPrincipal
    );
    assert.strictEqual(expDecision.success, false);
    assert.strictEqual(expDecision.errorCode, 'CONFLICT');
    assert.strictEqual(events[events.length - 1].eventType, 'REQUEST_EXPIRED');
    assert.strictEqual(events[events.length - 1].status, 'EXPIRED');
  });

  it('emits events for Discord button and slash command approval decisions', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });

    const ownerPrincipal = createDiscordPrincipal('owner-discord');
    const guardianId = 'guardian-discord';
    const requesterPrincipal = createDiscordPrincipal('requester-discord');

    const { resource } = await services.resource.createResource('Discord Vault', ownerPrincipal);
    await repositories.guardians.add({
      resourceId: resource.id,
      discordUserId: guardianId,
      role: 'GUARDIAN',
    });
    await repositories.resourceFields.create({
      resourceId: resource.id,
      name: 'DISCORD_KEY',
      value: 'discord-secret-value',
    });

    const events: ApprovalEvent[] = [];
    services.approval.events.subscribeAll((ev) => {
      events.push(ev);
    });

    // 1. Button APPROVE
    const req1 = await services.ports.createApprovalRequest(
      requesterPrincipal,
      resource.id,
      'secret.value.read',
      'DISCORD_KEY'
    );
    assert.ok(req1.success && req1.request);

    const mockButtonInteraction = {
      id: 'interaction-btn-1',
      customId: `purrmission:approve:${req1.request.id}`,
      user: { id: guardianId },
      message: { embeds: [] },
      deferUpdate: async () => {},
      editReply: async () => {},
      followUp: async () => {},
      reply: async () => {},
    } as unknown as ButtonInteraction;
    const mockClient = {} as unknown as Client;

    await handleApprovalButton(mockButtonInteraction, services, repositories, mockClient);

    assert.strictEqual(events[events.length - 1].eventType, 'REQUEST_APPROVED');
    assert.strictEqual(events[events.length - 1].status, 'APPROVED');
    assert.strictEqual(events[events.length - 1].requestId, req1.request.id);
    assert.deepStrictEqual(Object.keys(events[events.length - 1]).sort(), EXPECTED_EVENT_KEYS);

    // 2. Slash /deny
    const req2 = await services.ports.createApprovalRequest(
      requesterPrincipal,
      resource.id,
      'secret.value.read',
      'DISCORD_KEY'
    );
    assert.ok(req2.success && req2.request);

    const mockSlashInteraction = {
      id: 'interaction-slash-1',
      user: { id: guardianId },
      options: {
        getString: () => req2.request?.id ?? '',
      },
      reply: async () => {},
      followUp: async () => {},
      replied: false,
      deferred: false,
      client: { channels: { fetch: async () => null } },
    } as unknown as ChatInputCommandInteraction;

    await handleDecisionCommand(mockSlashInteraction, services, 'DENY');

    assert.strictEqual(events[events.length - 1].eventType, 'REQUEST_DENIED');
    assert.strictEqual(events[events.length - 1].status, 'DENIED');
    assert.strictEqual(events[events.length - 1].requestId, req2.request.id);
  });
});
