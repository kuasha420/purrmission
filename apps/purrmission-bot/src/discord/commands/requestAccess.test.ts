import { describe, it, mock } from 'node:test';
import assert from 'node:assert';
import { handleRequestAccess } from './requestAccess.js';
import type { CommandContext } from './context.js';
import type { ChatInputCommandInteraction } from 'discord.js';

describe('handleRequestAccess', () => {
  const resourceId = 'res-123';
  const userId = 'user-456';
  const mockResource = {
    id: resourceId,
    name: 'Production Database',
    mode: 'ONE_OF_N' as const,
    createdAt: new Date(),
  };

  function createMockInteraction(overrides?: Record<string, string | null>) {
    const mockReply = mock.fn(async () => {});
    const mockFollowUp = mock.fn(async () => {});
    const values: Record<string, string | null> = {
      'resource-id': resourceId,
      action: 'secret.value.read',
      'field-name': 'API_KEY',
      reason: null,
      ...overrides,
    };
    const interaction = {
      id: 'interaction-123',
      options: {
        getString: mock.fn((name: string, _required?: boolean) => values[name] ?? null),
      },
      user: { id: userId },
      reply: mockReply,
      followUp: mockFollowUp,
      replied: false,
      deferred: false,
    } as unknown as ChatInputCommandInteraction;

    return { interaction, mockReply, mockFollowUp };
  }

  function createVisibleRepos(overrides?: Record<string, unknown>) {
    return {
      resources: {
        findMetadataById: mock.fn(async () => mockResource),
        ...(overrides?.resources as Record<string, unknown>),
      },
      projects: {
        findEnvironmentByResourceId: mock.fn(async () => null),
        findById: mock.fn(async () => null),
        getMemberRole: mock.fn(async () => null),
      },
      guardians: {
        findByResourceAndUser: mock.fn(async () => ({
          id: 'g-1',
          resourceId,
          discordUserId: userId,
          role: 'GUARDIAN',
          createdAt: new Date(),
        })),
        ...(overrides?.guardians as Record<string, unknown>),
      },
    };
  }

  it('Branch 1: should reply with opaque error when resource is not found or unauthorized', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos({
        resources: { findMetadataById: mock.fn(async () => null) },
        guardians: { findByResourceAndUser: mock.fn(async () => null) },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ Unable to submit access request for this target.',
        ephemeral: true,
      }
    );
  });

  it('Branch 2a: should reply with opaque error on creation failure (no existence leak)', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos(),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({
            success: false,
            error: 'No active guardians configured for this resource',
          })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ Unable to submit access request for this target.',
        ephemeral: true,
      }
    );
  });

  it('Branch 2b: should handle creation failure with missing error string', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos(),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({
            success: false,
          })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ Unable to submit access request for this target.',
        ephemeral: true,
      }
    );
  });

  it('Branch 2c: should handle creation response with success=true but request=undefined', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos(),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({
            success: true,
            request: undefined,
          })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ Unable to submit access request for this target.',
        ephemeral: true,
      }
    );
  });

  it('Branch 3: should successfully create typed approval request via DomainPorts and notify user', async () => {
    const { interaction, mockReply } = createMockInteraction({
      reason: 'Need API key for incident triage',
    });
    const createdRequest = {
      id: 'req-success-100',
      resourceId,
      status: 'PENDING' as const,
      context: null,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    };

    const createApprovalRequestMock = mock.fn(async () => ({
      success: true,
      request: createdRequest,
    }));

    const context = {
      repositories: createVisibleRepos(),
      services: {
        ports: {
          createApprovalRequest: createApprovalRequestMock,
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    // Verify service call arguments
    assert.strictEqual(createApprovalRequestMock.mock.calls.length, 1);
    const callArgs = (
      createApprovalRequestMock.mock.calls[0] as unknown as { arguments: unknown[] }
    ).arguments;
    assert.strictEqual((callArgs[0] as { subjectId: string }).subjectId, userId);
    assert.strictEqual(callArgs[1], resourceId);
    assert.strictEqual(callArgs[2], 'secret.value.read');
    assert.strictEqual(callArgs[3], 'API_KEY');
    assert.deepStrictEqual(callArgs[4], {
      reason: 'Need API key for incident triage',
    });

    // Verify interaction reply
    assert.strictEqual(mockReply.mock.calls.length, 1);
    const replyArg = (
      mockReply.mock.calls[0] as unknown as {
        arguments: Array<{ content: string; ephemeral?: boolean }>;
      }
    ).arguments[0];
    assert.strictEqual(replyArg.ephemeral, true);
    assert.match(replyArg.content, /📝 \*\*Access request submitted for Production Database\*\*/);
    assert.match(replyArg.content, /Request ID: `req-success-100`/);
    assert.match(replyArg.content, /Field: `API_KEY`/);
  });

  it('rejects missing field-name for secret.value.read and rejects MANUAL_REQUEST', async () => {
    const missingField = createMockInteraction({ 'field-name': null });
    const ctx = {
      repositories: createVisibleRepos(),
      services: { ports: { createApprovalRequest: mock.fn(async () => ({ success: true })) } },
    } as unknown as CommandContext;

    await handleRequestAccess(missingField.interaction, ctx);
    assert.match(
      (missingField.mockReply.mock.calls[0] as unknown as { arguments: Array<{ content: string }> })
        .arguments[0].content,
      /field-name/i
    );

    const genericAction = createMockInteraction({ action: 'MANUAL_REQUEST' });
    await handleRequestAccess(genericAction.interaction, ctx);
    assert.deepStrictEqual(
      (genericAction.mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      { content: '❌ Unable to submit access request for this target.', ephemeral: true }
    );
  });

  it('truncates oversized reason strings to 500 characters before creating requests', async () => {
    const longReason = 'R'.repeat(2500);
    const { interaction } = createMockInteraction({ reason: longReason });
    const createApprovalRequestMock = mock.fn(async () => ({
      success: true,
      request: {
        id: 'req-long-reason',
        resourceId,
        status: 'PENDING' as const,
        context: null,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    }));
    const ctx = {
      repositories: createVisibleRepos(),
      services: { ports: { createApprovalRequest: createApprovalRequestMock } },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, ctx);
    const callArgs = (
      createApprovalRequestMock.mock.calls[0] as unknown as {
        arguments: [unknown, unknown, unknown, unknown, { reason?: string }];
      }
    ).arguments;
    assert.strictEqual(callArgs[4].reason?.length, 500);
  });

  it('Error handling: should reply with generic error when repository throws an exception', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos({
        resources: {
          findMetadataById: mock.fn(async () => {
            throw new Error('Database error');
          }),
        },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ An unexpected error occurred while requesting access.',
        ephemeral: true,
      }
    );
  });

  it('Error handling: should reply with generic error when createApprovalRequest throws an exception', async () => {
    const { interaction, mockReply } = createMockInteraction();
    const context = {
      repositories: createVisibleRepos(),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => {
            throw new Error('Creation unexpected error');
          }),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockReply.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ An unexpected error occurred while requesting access.',
        ephemeral: true,
      }
    );
  });

  it('Error handling: should call followUp when interaction is already deferred', async () => {
    const { interaction, mockReply, mockFollowUp } = createMockInteraction();
    interaction.deferred = true;
    const context = {
      repositories: createVisibleRepos({
        resources: {
          findMetadataById: mock.fn(async () => {
            throw new Error('Database error');
          }),
        },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 0);
    assert.strictEqual(mockFollowUp.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockFollowUp.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ An unexpected error occurred while requesting access.',
        ephemeral: true,
      }
    );
  });

  it('Error handling: should call followUp when interaction is already replied', async () => {
    const { interaction, mockReply, mockFollowUp } = createMockInteraction();
    interaction.replied = true;
    const context = {
      repositories: createVisibleRepos({
        resources: {
          findMetadataById: mock.fn(async () => {
            throw new Error('Database error');
          }),
        },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await handleRequestAccess(interaction, context);

    assert.strictEqual(mockReply.mock.calls.length, 0);
    assert.strictEqual(mockFollowUp.mock.calls.length, 1);
    assert.deepStrictEqual(
      (mockFollowUp.mock.calls[0] as unknown as { arguments: unknown[] }).arguments[0],
      {
        content: '❌ An unexpected error occurred while requesting access.',
        ephemeral: true,
      }
    );
  });

  it('Error handling: should catch replyError without throwing when interaction.reply throws an exception', async () => {
    const { interaction } = createMockInteraction();
    interaction.reply = mock.fn(async () => {
      throw new Error('Discord API error on reply');
    });
    const context = {
      repositories: createVisibleRepos({
        resources: {
          findMetadataById: mock.fn(async () => {
            throw new Error('Database error');
          }),
        },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await assert.doesNotReject(async () => {
      await handleRequestAccess(interaction, context);
    });
  });

  it('Error handling: should catch replyError without throwing when interaction.followUp throws an exception', async () => {
    const { interaction } = createMockInteraction();
    interaction.deferred = true;
    interaction.followUp = mock.fn(async () => {
      throw new Error('Discord API error on followUp');
    });
    const context = {
      repositories: createVisibleRepos({
        resources: {
          findMetadataById: mock.fn(async () => {
            throw new Error('Database error');
          }),
        },
      }),
      services: {
        ports: {
          createApprovalRequest: mock.fn(async () => ({ success: true })),
        },
      },
    } as unknown as CommandContext;

    await assert.doesNotReject(async () => {
      await handleRequestAccess(interaction, context);
    });
  });
});
