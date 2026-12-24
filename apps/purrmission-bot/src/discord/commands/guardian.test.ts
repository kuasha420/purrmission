import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMockChatInputInteraction,
  createMockUser,
  extractDiscordText,
} from '../../test/discordMock.js';
import type { CommandContext } from './context.js';
import { handleGuardianCommand } from './guardian.js';

const replyContent = extractDiscordText;

describe('handleGuardianCommand', () => {
  let mockContext: CommandContext;
  let addGuardianCalls: { resourceId: string; userId: string; actorId: string }[];
  let removeGuardianCalls: { resourceId: string; targetUserId: string; actorId: string }[];
  let listGuardiansCalls: { resourceId: string; actorId: string }[];

  beforeEach(() => {
    addGuardianCalls = [];
    removeGuardianCalls = [];
    listGuardiansCalls = [];

    mockContext = {
      services: {
        resource: {
          addGuardian: async (resourceId: string, userId: string, actorId: string) => {
            addGuardianCalls.push({ resourceId, userId, actorId });
            return { success: true, guardian: { id: 'g-1', role: 'GUARDIAN' } };
          },
          removeGuardian: async (resourceId: string, actorId: string, targetUserId: string) => {
            removeGuardianCalls.push({ resourceId, actorId, targetUserId });
            return { success: true };
          },
          listGuardians: async (resourceId: string, actorId: string) => {
            listGuardiansCalls.push({ resourceId, actorId });
            return {
              success: true,
              guardians: [
                { discordUserId: 'u1', role: 'OWNER' },
                { discordUserId: 'u2', role: 'GUARDIAN' },
              ],
            };
          },
        },
      },
      repositories: {},
    } as unknown as CommandContext;
  });

  function makeInteraction(options: {
    commandName?: string;
    subcommandGroup?: string | null;
    subcommand: string;
  }) {
    const targetUser = createMockUser({ id: 'target-user-id', tag: 'Tag#1234' }).user;
    return createMockChatInputInteraction({
      commandName: options.commandName ?? 'guardian',
      userId: 'caller-id',
      options: {
        subcommandGroup: options.subcommandGroup ?? null,
        subcommand: options.subcommand,
        strings: { 'resource-id': 'res-123' },
        users: { user: targetUser },
      },
    });
  }

  it('routes /guardian add, remove, and list', async () => {
    const add = makeInteraction({ subcommand: 'add' });
    await handleGuardianCommand(add.interaction, mockContext);
    assert.deepEqual(addGuardianCalls, [
      { resourceId: 'res-123', userId: 'target-user-id', actorId: 'caller-id' },
    ]);
    assert.match(replyContent(add.replyCalls[0]), /Guardian Added/);

    const remove = makeInteraction({ subcommand: 'remove' });
    await handleGuardianCommand(remove.interaction, mockContext);
    assert.deepEqual(removeGuardianCalls, [
      { resourceId: 'res-123', targetUserId: 'target-user-id', actorId: 'caller-id' },
    ]);
    assert.match(replyContent(remove.replyCalls[0]), /Removed/);

    const list = makeInteraction({ subcommand: 'list' });
    await handleGuardianCommand(list.interaction, mockContext);
    assert.deepEqual(listGuardiansCalls, [{ resourceId: 'res-123', actorId: 'caller-id' }]);
    assert.match(replyContent(list.replyCalls[0]), /Resource Guardians/);
    assert.match(replyContent(list.replyCalls[0]), /👑 Owner/);
    assert.match(replyContent(list.replyCalls[0]), /🛡️ Guardian/);
    const listReply = list.replyCalls[0];
    assert.ok(typeof listReply === 'object');
    assert.deepEqual(listReply.allowedMentions, { users: [] });
  });

  it('routes /purrmission guardian remove and list', async () => {
    const remove = makeInteraction({
      commandName: 'purrmission',
      subcommandGroup: 'guardian',
      subcommand: 'remove',
    });
    await handleGuardianCommand(remove.interaction, mockContext);
    assert.equal(removeGuardianCalls.length, 1);
    assert.match(replyContent(remove.replyCalls[0]), /Removed/);

    const list = makeInteraction({
      commandName: 'purrmission',
      subcommandGroup: 'guardian',
      subcommand: 'list',
    });
    await handleGuardianCommand(list.interaction, mockContext);
    assert.equal(listGuardiansCalls.length, 1);
    assert.match(replyContent(list.replyCalls[0]), /Resource Guardians/);
  });

  it('shows error for unknown guardian subcommand', async () => {
    const unknown = makeInteraction({ subcommand: 'unknown_cmd' });
    await handleGuardianCommand(unknown.interaction, mockContext);
    assert.equal(addGuardianCalls.length, 0);
    assert.equal(removeGuardianCalls.length, 0);
    assert.match(replyContent(unknown.replyCalls[0]), /Unknown subcommand/);
  });
});
