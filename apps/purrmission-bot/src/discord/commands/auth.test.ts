import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';
import { createMockChatInputInteraction } from '../../test/discordMock.js';
import { authCommand, handleAuthLogin } from './auth.js';
import type { CommandContext } from './context.js';

function replyContent(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object' && 'content' in payload) {
    return String((payload as { content?: unknown }).content ?? '');
  }
  return '';
}

describe('/auth command definition', () => {
  test('accepts the full 64-bit device-flow user code', () => {
    const definition = authCommand.toJSON();
    const login = definition.options?.find((option) => option.name === 'login');
    assert.ok(login && 'options' in login);
    const code = login.options?.find((option) => option.name === 'code');

    assert.ok(code && 'max_length' in code && 'min_length' in code);
    assert.equal(code.min_length, 19);
    assert.equal(code.max_length, 19);
  });
});

describe('Discord Command: handleAuthLogin', () => {
  function createAuthContext(approveSession: (code: string, userId: string) => Promise<boolean>) {
    return {
      services: {
        auth: { approveSession },
      },
    } as unknown as CommandContext;
  }

  test('replies with success when session is approved', async () => {
    const mockApproveSession = mock.fn(async () => true);
    const handle = createMockChatInputInteraction({
      userId: 'user-123',
      options: { strings: { code: 'ABCD-1234-EF56-7890' } },
    });

    await handleAuthLogin(handle.interaction, createAuthContext(mockApproveSession));

    assert.equal(mockApproveSession.mock.callCount(), 1);
    assert.deepEqual(mockApproveSession.mock.calls[0].arguments, [
      'ABCD-1234-EF56-7890',
      'user-123',
    ]);
    assert.equal(handle.replyCalls.length, 1);
    assert.match(replyContent(handle.replyCalls[0]), /Successfully authenticated/);
  });

  test('replies with error when session is not approved', async () => {
    const handle = createMockChatInputInteraction({
      userId: 'user-123',
      options: { strings: { code: 'INVALID' } },
    });

    await handleAuthLogin(
      handle.interaction,
      createAuthContext(async () => false)
    );

    assert.equal(handle.replyCalls.length, 1);
    assert.match(replyContent(handle.replyCalls[0]), /Failed to approve session/);
  });

  test('handles internal errors gracefully', async () => {
    const handle = createMockChatInputInteraction({
      userId: 'user-123',
      options: { strings: { code: 'ERROR' } },
    });

    await handleAuthLogin(
      handle.interaction,
      createAuthContext(async () => {
        throw new Error('Internal Boom');
      })
    );

    assert.equal(handle.replyCalls.length, 1);
    assert.match(replyContent(handle.replyCalls[0]), /internal error occurred/);
  });
});
