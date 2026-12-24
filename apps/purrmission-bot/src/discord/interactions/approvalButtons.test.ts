import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Services } from '../../domain/services.js';
import type { Repositories } from '../../domain/repositories.js';
import { createMockButtonInteraction, createMockDiscordClient } from '../../test/discordMock.js';
import { createApprovalEmbed, handleApprovalButton } from './approvalButtons.js';

function textOf(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object' && 'content' in payload) {
    return String((payload as { content?: unknown }).content ?? '');
  }
  return '';
}

function createNoReadRepositories(onRead: () => void): Repositories {
  return new Proxy(
    {},
    {
      get() {
        onRead();
        throw new Error('approval must not read value-bearing repositories');
      },
    }
  ) as Repositories;
}

describe('approval buttons', () => {
  it('records APPROVE without reading value-bearing repos or revealing secrets', async () => {
    let discordFetches = 0;
    let repositoryReads = 0;
    const handle = createMockButtonInteraction({
      customId: 'purrmission:approve:req-1',
      userId: 'guardian-1',
      embeds: [createApprovalEmbed('resource', {}, null).data as never],
    });
    const services = {
      ports: {
        recordApprovalDecision: async () => ({ success: true }),
        getApprovalRequest: async () => ({
          id: 'req-1',
          resourceId: 'resource-1',
          status: 'APPROVED',
          context: { type: 'FIELD_ACCESS', requesterId: 'requester-1', fieldName: 'SECRET' },
        }),
      },
    } as unknown as Services;
    const repositories = createNoReadRepositories(() => {
      repositoryReads += 1;
    });
    const discordClient = createMockDiscordClient({
      fetchUser: async () => {
        discordFetches += 1;
        throw new Error('approval must not DM or reveal to the requester');
      },
    });

    await handleApprovalButton(handle.interaction, services, repositories, discordClient);

    assert.equal(repositoryReads, 0);
    assert.equal(discordFetches, 0);
    assert.equal(handle.getDeferUpdateCount(), 1);
    assert.equal(handle.editReplyCalls.length, 1);
  });

  it('records DENY flow and disables buttons with DENIED state', async () => {
    const recorded: Array<{ requestId: string; action: string }> = [];
    const handle = createMockButtonInteraction({
      customId: 'purrmission:deny:req-deny-1',
      userId: 'guardian-2',
      embeds: [createApprovalEmbed('db-creds', { key: 'PW' }, null).data as never],
    });
    const services = {
      ports: {
        recordApprovalDecision: async (_principal: unknown, requestId: string, action: string) => {
          recorded.push({ requestId, action });
          return { success: true };
        },
        getApprovalRequest: async () => ({
          id: 'req-deny-1',
          resourceId: 'res-1',
          status: 'DENIED',
        }),
      },
    } as unknown as Services;

    await handleApprovalButton(
      handle.interaction,
      services,
      createNoReadRepositories(() => {}),
      createMockDiscordClient()
    );

    assert.deepEqual(recorded, [{ requestId: 'req-deny-1', action: 'DENY' }]);
    assert.equal(handle.getDeferUpdateCount(), 1);
    assert.equal(handle.editReplyCalls.length, 1);
    const edit = handle.editReplyCalls[0];
    assert.ok(typeof edit === 'object' && edit.embeds?.length === 1);
    const embedJson = JSON.stringify(edit.embeds[0]);
    assert.match(embedJson, /DENIED/);
  });

  it('rejects malformed customId without deferring or touching services', async () => {
    let called = false;
    const handle = createMockButtonInteraction({
      customId: 'purrmission:invalid:req-1',
    });
    const services = {
      ports: {
        recordApprovalDecision: async () => {
          called = true;
          return { success: true };
        },
      },
    } as unknown as Services;

    await handleApprovalButton(
      handle.interaction,
      services,
      createNoReadRepositories(() => {}),
      createMockDiscordClient()
    );

    assert.equal(called, false);
    assert.equal(handle.getDeferUpdateCount(), 0);
    assert.equal(handle.replyCalls.length, 1);
    assert.match(textOf(handle.replyCalls[0]), /Invalid button action/);
  });

  it('reports conflict/expired failure and unexpected errors via ephemeral followUp', async () => {
    const failedHandle = createMockButtonInteraction({
      customId: 'purrmission:approve:req-expired',
    });
    const failedServices = {
      ports: {
        recordApprovalDecision: async () => ({
          success: false,
          error: 'Request expired or already resolved',
        }),
      },
    } as unknown as Services;

    await handleApprovalButton(
      failedHandle.interaction,
      failedServices,
      createNoReadRepositories(() => {}),
      createMockDiscordClient()
    );
    assert.equal(failedHandle.followUpCalls.length, 1);
    assert.match(textOf(failedHandle.followUpCalls[0]), /decision recording failed/i);

    const missingHandle = createMockButtonInteraction({
      customId: 'purrmission:approve:req-gone',
    });
    const missingServices = {
      ports: {
        recordApprovalDecision: async () => ({ success: true }),
        getApprovalRequest: async () => null,
      },
    } as unknown as Services;

    await handleApprovalButton(
      missingHandle.interaction,
      missingServices,
      createNoReadRepositories(() => {}),
      createMockDiscordClient()
    );
    assert.equal(missingHandle.followUpCalls.length, 1);
    assert.match(textOf(missingHandle.followUpCalls[0]), /Could not retrieve approval request/);

    const errHandle = createMockButtonInteraction({
      customId: 'purrmission:approve:req-boom',
    });
    const errServices = {
      ports: {
        recordApprovalDecision: async () => {
          throw new Error('transient DB lock');
        },
      },
    } as unknown as Services;

    await handleApprovalButton(
      errHandle.interaction,
      errServices,
      createNoReadRepositories(() => {}),
      createMockDiscordClient()
    );
    assert.equal(errHandle.followUpCalls.length, 1);
    assert.match(textOf(errHandle.followUpCalls[0]), /Failed to process your decision/);
  });
});
