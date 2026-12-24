import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMockChatInputInteraction,
  createMockUser,
  extractDiscordText,
} from '../../test/discordMock.js';
import { handleCheckDmConnectivityCommand } from './checkDmConnectivity.js';

const textOf = extractDiscordText;

describe('handleCheckDmConnectivityCommand', () => {
  it('sends test DM and replies with success message', async () => {
    const handle = createMockChatInputInteraction({ userId: 'test-user-id' });

    await handleCheckDmConnectivityCommand(handle.interaction);

    assert.deepEqual(handle.deferReplyCalls, [{ ephemeral: true }]);
    assert.equal(handle.userHandle.dmCalls.length, 1);
    assert.match(textOf(handle.userHandle.dmCalls[0]), /Connectivity Test/);
    assert.equal(handle.editReplyCalls.length, 1);
    assert.match(textOf(handle.editReplyCalls[0]), /Succeeded/);
  });

  it('replies with troubleshooting instructions on DM failure', async () => {
    const closedUser = createMockUser({
      id: 'test-user-id',
      createDM: async () => {
        throw new Error('Cannot send messages to this user');
      },
    }).user;
    const handle = createMockChatInputInteraction({ user: closedUser });

    await handleCheckDmConnectivityCommand(handle.interaction);

    assert.deepEqual(handle.deferReplyCalls, [{ ephemeral: true }]);
    assert.equal(handle.editReplyCalls.length, 1);
    assert.match(textOf(handle.editReplyCalls[0]), /Failed/);
    assert.match(textOf(handle.editReplyCalls[0]), /Allow direct messages/);
  });
});
