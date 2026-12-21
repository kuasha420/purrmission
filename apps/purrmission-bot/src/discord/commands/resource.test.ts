/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { handleResourceAutocomplete, handleResourceCommand, resourceCommand } from './resource.js';
import type { CommandContext } from './context.js';
import type { AutocompleteInteraction, ChatInputCommandInteraction } from 'discord.js';
import { createInMemoryRepositories } from '../../domain/repositories.mock.js';
import { createServices } from '../../domain/services.js';

describe('handleResourceAutocomplete', () => {
  let mockInteraction: AutocompleteInteraction;
  let mockOptions: AutocompleteInteraction['options'];
  let mockContext: CommandContext;
  let respondCalls: any[] = [];
  let findByUserIdOverrides: any[] = [];
  let findMetadataManyByIdsOverrides: any[] = [];
  let findMetadataManyByIdsCalls: Array<{ ids: string[]; query?: string }> = [];
  let findByResourceIdOverrides: any[] = [];

  beforeEach(() => {
    respondCalls = [];
    findByUserIdOverrides = [];
    findMetadataManyByIdsOverrides = [];
    findMetadataManyByIdsCalls = [];
    findByResourceIdOverrides = [];

    mockOptions = {
      getSubcommandGroup: ((_required?: boolean) => {
        return null;
      }) as any,
      getSubcommand: ((_required?: boolean) => {
        return null;
      }) as any,
      getFocused: ((_full: boolean) => {
        // Default implementation, overridden in tests
        return { name: 'unknown', value: '' };
      }) as any,
      getString: ((_name: string) => {
        return '';
      }) as any,
    } as AutocompleteInteraction['options'];

    mockInteraction = {
      user: { id: 'user-1' } as any,
      options: mockOptions,
      respond: ((options: any[]) => {
        respondCalls.push(options);
        return Promise.resolve();
      }) as any,
    } as unknown as AutocompleteInteraction;

    mockContext = {
      repositories: {
        guardians: {
          findByUserId: async (_userId: string) => {
            return findByUserIdOverrides;
          },
          findByResourceAndUser: async (resourceId: string, userId: string) => {
            return (
              findByUserIdOverrides.find(
                (g) => g.resourceId === resourceId && g.discordUserId === userId
              ) ?? null
            );
          },
        } as any,
        resources: {
          findMetadataManyByIds: async (ids: string[], query?: string) => {
            findMetadataManyByIdsCalls.push({ ids, query });
            return findMetadataManyByIdsOverrides;
          },
        } as any,
        resourceFields: {
          findByResourceId: async () => {
            throw new Error('Metadata autocomplete must never decrypt secret field values');
          },
          findMetadataByResourceId: async (_resourceId: string) => {
            return findByResourceIdOverrides;
          },
        } as any,
        totp: {} as any, // Not used in these tests
      } as any,
    } as unknown as CommandContext;
  });

  it('should return matching resources for resource-id autocomplete', async () => {
    // Setup
    mockOptions.getFocused = () => ({ name: 'resource-id', value: 'cool' }) as any;

    // User is guardian of 2 resources
    findByUserIdOverrides = [
      { resourceId: 'res-1', discordUserId: 'user-1', id: 'g1', createdAt: new Date() },
      { resourceId: 'res-2', discordUserId: 'user-1', id: 'g2', createdAt: new Date() },
    ];

    // Resource details
    findMetadataManyByIdsOverrides = [
      { id: 'res-1', name: 'My Cool Resource', mode: 'ONE_OF_N' },
      { id: 'res-2', name: 'Other Resource', mode: 'ONE_OF_N' },
    ];

    // Execute
    await handleResourceAutocomplete(
      mockInteraction as AutocompleteInteraction,
      mockContext as CommandContext
    );

    // Verify
    assert.strictEqual(respondCalls.length, 1);
    assert.deepStrictEqual(respondCalls[0], [{ name: 'My Cool Resource', value: 'res-1' }]);
    assert.deepStrictEqual(findMetadataManyByIdsCalls[0], {
      ids: ['res-1', 'res-2'],
      query: undefined,
    });
  });

  it('should return nothing if user has no guardianships', async () => {
    // Setup
    mockOptions.getFocused = () => ({ name: 'resource-id', value: '' }) as any;
    findByUserIdOverrides = [];

    // Execute
    await handleResourceAutocomplete(
      mockInteraction as AutocompleteInteraction,
      mockContext as CommandContext
    );

    // Verify
    assert.strictEqual(respondCalls.length, 1);
    assert.deepStrictEqual(respondCalls[0], []);
  });

  it('should handle cases where some resources are not found', async () => {
    // Setup
    mockOptions.getFocused = () => ({ name: 'resource-id', value: '' }) as any;

    // User is guardian of 2 resources
    findByUserIdOverrides = [
      { resourceId: 'res-1', discordUserId: 'user-1', id: 'g1', createdAt: new Date() },
      { resourceId: 'res-2', discordUserId: 'user-1', id: 'g2', createdAt: new Date() },
    ];

    // Only one resource found (res-2 is missing/deleted)
    findMetadataManyByIdsOverrides = [{ id: 'res-1', name: 'My Cool Resource', mode: 'ONE_OF_N' }];

    // Execute
    await handleResourceAutocomplete(
      mockInteraction as AutocompleteInteraction,
      mockContext as CommandContext
    );

    // Verify matches only the found resource
    assert.strictEqual(respondCalls.length, 1);
    assert.deepStrictEqual(respondCalls[0], [{ name: 'My Cool Resource', value: 'res-1' }]);
  });

  it('should autocomplete fields via metadata only when authorized and deny unauthorized callers', async () => {
    // Setup authorized OWNER
    mockOptions.getSubcommandGroup = () => 'fields';
    mockOptions.getSubcommand = () => 'get';
    mockOptions.getFocused = () => ({ name: 'name', value: 'pass' }) as any;
    mockOptions.getString = () => 'res-1';

    findByUserIdOverrides = [
      { resourceId: 'res-1', discordUserId: 'user-1', id: 'g1', role: 'OWNER' },
    ];
    findByResourceIdOverrides = [
      { name: 'password', id: 'f1', resourceId: 'res-1', version: 'v1' },
      { name: 'username', id: 'f2', resourceId: 'res-1', version: 'v1' },
    ];

    // Execute as authorized owner
    await handleResourceAutocomplete(
      mockInteraction as AutocompleteInteraction,
      mockContext as CommandContext
    );

    // Verify metadata autocomplete succeeds without decrypting
    assert.strictEqual(respondCalls.length, 1);
    assert.deepStrictEqual(respondCalls[0], [{ name: 'password', value: 'password' }]);

    // Execute as unauthorized explicit Guardian (no secret.metadata.read without pending request)
    findByUserIdOverrides = [
      { resourceId: 'res-1', discordUserId: 'user-1', id: 'g1', role: 'GUARDIAN' },
    ];
    await handleResourceAutocomplete(
      mockInteraction as AutocompleteInteraction,
      mockContext as CommandContext
    );
    assert.strictEqual(respondCalls.length, 2);
    assert.deepStrictEqual(respondCalls[1], []);
  });

  it('should cap /resource register names at 100 characters', () => {
    const registerOption = (resourceCommand.toJSON() as any).options?.find(
      (option: any) => option.name === 'register'
    );
    const nameOption = registerOption?.options?.find((option: any) => option.name === 'name');

    assert.strictEqual(nameOption?.max_length, 100);
  });

  it('requires an explicit one-time consent ID for /resource 2fa link', () => {
    const twoFaGroup = (resourceCommand.toJSON() as any).options?.find(
      (option: any) => option.name === '2fa'
    );
    const linkSubcommand = twoFaGroup?.options?.find((option: any) => option.name === 'link');
    const consentOption = linkSubcommand?.options?.find(
      (option: any) => option.name === 'consent-id'
    );

    assert.strictEqual(consentOption?.required, true);
  });

  it('does not let an explicit Guardian create, reveal, or delete secret fields directly', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const resourceId = 'resource-guardian-negative';
    const guardianId = 'explicit-guardian';

    await repositories.resources.create({
      id: resourceId,
      name: 'Protected Resource',
      mode: 'ONE_OF_N',
    });
    await repositories.guardians.add({
      id: 'guardian-row',
      resourceId,
      discordUserId: guardianId,
      role: 'GUARDIAN',
    });
    await repositories.guardians.add({
      id: 'owner-row',
      resourceId,
      discordUserId: 'resource-owner',
      role: 'OWNER',
    });
    await repositories.resourceFields.create({
      resourceId,
      name: 'EXISTING',
      value: 'owner-created',
    });

    const commandContext = { repositories, services } as CommandContext;
    const replies: any[] = [];
    let directRevealDmCreated = false;

    const interactionFor = (subcommand: 'add' | 'get' | 'remove'): ChatInputCommandInteraction =>
      ({
        user: {
          id: guardianId,
          createDM: async () => {
            directRevealDmCreated = true;
            return { send: async () => undefined };
          },
        },
        options: {
          getSubcommandGroup: () => 'fields',
          getSubcommand: () => subcommand,
          getString: (name: string) => {
            if (name === 'resource-id') return resourceId;
            if (name === 'name') return subcommand === 'add' ? 'NEW_FIELD' : 'EXISTING';
            if (name === 'value') return 'must-not-write';
            return null;
          },
        },
        client: {
          users: {
            fetch: async () => ({
              createDM: async () => ({ send: async () => undefined }),
            }),
          },
        },
        reply: async (payload: any) => {
          replies.push(payload);
        },
      }) as unknown as ChatInputCommandInteraction;

    await handleResourceCommand(interactionFor('add'), commandContext);
    await handleResourceCommand(interactionFor('get'), commandContext);
    await handleResourceCommand(interactionFor('remove'), commandContext);

    assert.match(replies[0].content, /do not have permission to add fields/i);
    assert.match(replies[1].content, /access request sent/i);
    assert.match(replies[2].content, /do not have permission to remove fields/i);
    assert.strictEqual(directRevealDmCreated, false, 'Guardian must not receive the secret value');
    assert.strictEqual(
      await repositories.resourceFields.findByResourceAndName(resourceId, 'NEW_FIELD'),
      null
    );
    assert.ok(await repositories.resourceFields.findByResourceAndName(resourceId, 'EXISTING'));
  });

  it('filters stale linked OWNER rows in /resource list and passes typed principal in /resource fields add', async () => {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const project = await services.ports.createProject(
      {
        type: 'DISCORD_USER',
        id: 'discord:real-owner',
        subjectId: 'real-owner',
        authKind: 'DISCORD',
      },
      { name: 'Linked Proj' }
    );
    const env = await services.ports.createEnvironment(
      {
        type: 'DISCORD_USER',
        id: 'discord:real-owner',
        subjectId: 'real-owner',
        authKind: 'DISCORD',
      },
      { projectId: project.id, name: 'Prod', slug: 'prod' }
    );
    assert.ok(env.resourceId);
    const linkedResId = env.resourceId;
    await repositories.guardians.add({
      resourceId: linkedResId,
      discordUserId: 'stale-owner',
      role: 'OWNER',
    });
    await repositories.guardians.add({
      resourceId: linkedResId,
      discordUserId: 'real-guardian',
      role: 'GUARDIAN',
    });

    const commandContext = { repositories, services } as CommandContext;
    const runList = async (userId: string): Promise<string> => {
      let out = '';
      await handleResourceCommand(
        {
          id: `list-${userId}`,
          user: { id: userId },
          options: { getSubcommandGroup: () => null, getSubcommand: () => 'list' },
          reply: async (payload: { content: string }) => {
            out = payload.content;
          },
        } as unknown as ChatInputCommandInteraction,
        commandContext
      );
      return out;
    };

    assert.match(await runList('stale-owner'), /do not own or guard any resources/i);
    assert.match(await runList('real-owner'), new RegExp(linkedResId));
    assert.match(await runList('real-guardian'), new RegExp(linkedResId));

    const runAutocomplete = async (
      userId: string
    ): Promise<Array<{ name: string; value: string }>> => {
      let choices: Array<{ name: string; value: string }> = [];
      await handleResourceAutocomplete(
        {
          id: `auto-${userId}`,
          user: { id: userId },
          options: {
            getSubcommandGroup: () => null,
            getSubcommand: () => null,
            getFocused: () => ({ name: 'resource-id', value: '' }),
          },
          respond: async (items: Array<{ name: string; value: string }>) => {
            choices = items;
          },
        } as unknown as AutocompleteInteraction,
        commandContext
      );
      return choices;
    };

    assert.deepStrictEqual(await runAutocomplete('stale-owner'), []);
    assert.deepStrictEqual(
      (await runAutocomplete('real-owner')).map((c) => c.value),
      [linkedResId]
    );
    assert.deepStrictEqual(
      (await runAutocomplete('real-guardian')).map((c) => c.value),
      [linkedResId]
    );

    // Owner adding a field passes typed principal and persists field + audit
    let addReply = '';
    await handleResourceCommand(
      {
        id: 'add-corr-1',
        user: { id: 'real-owner' },
        options: {
          getSubcommandGroup: () => 'fields',
          getSubcommand: () => 'add',
          getString: (name: string) => {
            if (name === 'resource-id') return linkedResId;
            if (name === 'name') return 'DB_URL';
            if (name === 'value') return 'postgres://secret';
            return null;
          },
        },
        reply: async (payload: { content: string }) => {
          addReply = payload.content;
        },
      } as unknown as ChatInputCommandInteraction,
      commandContext
    );
    assert.match(addReply, /Field added successfully/i);
    const saved = await repositories.resourceFields.findByResourceAndName(linkedResId, 'DB_URL');
    assert.strictEqual(saved?.value, 'postgres://secret');
  });
});
