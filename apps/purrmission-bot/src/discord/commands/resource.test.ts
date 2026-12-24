import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleResourceAutocomplete, handleResourceCommand, resourceCommand } from './resource.js';
import type { CommandContext } from './context.js';
import { createInMemoryRepositories } from '../../domain/repositories.mock.js';
import { createServices } from '../../domain/services.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { rateLimiter } from '../../infra/rateLimit.js';
import {
  createMockAutocompleteInteraction,
  createMockChatInputInteraction,
  createMockDiscordClient,
  extractDiscordText,
} from '../../test/discordMock.js';

const replyContent = extractDiscordText;

describe('resource command module', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  function createContext(): {
    context: CommandContext;
    repositories: ReturnType<typeof createInMemoryRepositories>;
    services: ReturnType<typeof createServices>;
  } {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    return {
      repositories,
      services,
      context: { repositories, services },
    };
  }

  describe('command definition', () => {
    it('caps /resource register names at 100 characters', () => {
      const json = resourceCommand.toJSON();
      const registerOption = json.options?.find((option) => option.name === 'register');
      assert.ok(registerOption && 'options' in registerOption);
      const nameOption = registerOption.options?.find((option) => option.name === 'name');
      assert.ok(nameOption && 'max_length' in nameOption);
      assert.equal(nameOption.max_length, 100);
    });

    it('requires an explicit one-time consent ID for /resource 2fa link', () => {
      const json = resourceCommand.toJSON();
      const twoFaGroup = json.options?.find((option) => option.name === '2fa');
      assert.ok(twoFaGroup && 'options' in twoFaGroup);
      const linkSubcommand = twoFaGroup.options?.find((option) => option.name === 'link');
      assert.ok(linkSubcommand && 'options' in linkSubcommand);
      const consentOption = linkSubcommand.options?.find((option) => option.name === 'consent-id');
      assert.equal(consentOption?.required, true);
    });
  });

  describe('autocomplete', () => {
    it('returns matching resources for resource-id autocomplete and empty when none', async () => {
      const { context, repositories } = createContext();
      const res1 = await repositories.resources.create({
        id: 'res-1',
        name: 'My Cool Resource',
        mode: 'ONE_OF_N',
      });
      const res2 = await repositories.resources.create({
        id: 'res-2',
        name: 'Other Resource',
        mode: 'ONE_OF_N',
      });
      await repositories.guardians.add({
        id: 'g1',
        resourceId: res1.id,
        discordUserId: 'user-1',
        role: 'OWNER',
      });
      await repositories.guardians.add({
        id: 'g2',
        resourceId: res2.id,
        discordUserId: 'user-1',
        role: 'GUARDIAN',
      });

      const matchHandle = createMockAutocompleteInteraction({
        userId: 'user-1',
        options: { focused: { name: 'resource-id', value: 'cool' } },
      });
      await handleResourceAutocomplete(matchHandle.interaction, context);
      assert.deepEqual(matchHandle.respondCalls, [[{ name: 'My Cool Resource', value: 'res-1' }]]);

      // Duplicate resource names are disambiguated with short ID prefix
      const dup1 = await repositories.resources.create({
        id: 'dup-aaaa-1111',
        name: 'Shared Name',
        mode: 'ONE_OF_N',
      });
      const dup2 = await repositories.resources.create({
        id: 'dup-bbbb-2222',
        name: 'Shared Name',
        mode: 'ONE_OF_N',
      });
      await repositories.guardians.add({
        id: 'g-dup-1',
        resourceId: dup1.id,
        discordUserId: 'user-dup',
        role: 'OWNER',
      });
      await repositories.guardians.add({
        id: 'g-dup-2',
        resourceId: dup2.id,
        discordUserId: 'user-dup',
        role: 'OWNER',
      });
      const dupHandle = createMockAutocompleteInteraction({
        userId: 'user-dup',
        options: { focused: { name: 'resource-id', value: 'shared' } },
      });
      await handleResourceAutocomplete(dupHandle.interaction, context);
      assert.deepEqual(dupHandle.respondCalls, [
        [
          { name: 'Shared Name (dup-aaaa)', value: 'dup-aaaa-1111' },
          { name: 'Shared Name (dup-bbbb)', value: 'dup-bbbb-2222' },
        ],
      ]);

      const emptyHandle = createMockAutocompleteInteraction({
        userId: 'user-no-resources',
        options: { focused: { name: 'resource-id', value: '' } },
      });
      await handleResourceAutocomplete(emptyHandle.interaction, context);
      assert.deepEqual(emptyHandle.respondCalls, [[]]);
    });

    it('skips deleted/orphaned resources in resource-id autocomplete', async () => {
      const { context, repositories } = createContext();
      await repositories.resources.create({
        id: 'res-1',
        name: 'My Cool Resource',
        mode: 'ONE_OF_N',
      });
      await repositories.guardians.add({
        id: 'g1',
        resourceId: 'res-1',
        discordUserId: 'user-1',
        role: 'OWNER',
      });
      await repositories.guardians.add({
        id: 'g2',
        resourceId: 'res-deleted',
        discordUserId: 'user-1',
        role: 'GUARDIAN',
      });

      const handle = createMockAutocompleteInteraction({
        userId: 'user-1',
        options: { focused: { name: 'resource-id', value: '' } },
      });
      await handleResourceAutocomplete(handle.interaction, context);
      assert.deepEqual(handle.respondCalls, [[{ name: 'My Cool Resource', value: 'res-1' }]]);
    });

    it('autocompletes fields via metadata only for authorized owner and denies guardian without request', async () => {
      const { context, repositories } = createContext();
      repositories.resourceFields.findByResourceId = async () => {
        throw new Error('Metadata autocomplete must never decrypt secret field values');
      };

      await repositories.resources.create({
        id: 'res-1',
        name: 'Secret Res',
        mode: 'ONE_OF_N',
      });
      await repositories.resourceFields.create({
        resourceId: 'res-1',
        name: 'password',
        value: 'super-secret',
      });
      await repositories.resourceFields.create({
        resourceId: 'res-1',
        name: 'username',
        value: 'admin',
      });
      await repositories.guardians.add({
        id: 'g-owner',
        resourceId: 'res-1',
        discordUserId: 'owner-1',
        role: 'OWNER',
      });
      await repositories.guardians.add({
        id: 'g-guard',
        resourceId: 'res-1',
        discordUserId: 'guard-1',
        role: 'GUARDIAN',
      });

      const ownerAuto = createMockAutocompleteInteraction({
        userId: 'owner-1',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'get',
          focused: { name: 'name', value: 'pass' },
          strings: { 'resource-id': 'res-1' },
        },
      });
      await handleResourceAutocomplete(ownerAuto.interaction, context);
      assert.deepEqual(ownerAuto.respondCalls, [[{ name: 'password', value: 'password' }]]);

      const guardAuto = createMockAutocompleteInteraction({
        userId: 'guard-1',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'get',
          focused: { name: 'name', value: 'pass' },
          strings: { 'resource-id': 'res-1' },
        },
      });
      await handleResourceAutocomplete(guardAuto.interaction, context);
      assert.deepEqual(guardAuto.respondCalls, [[]]);
    });
  });

  describe('/resource register & list', () => {
    it('registers a resource, rejects blank names, and handles creation failures', async () => {
      const { context, services } = createContext();

      const blank = createMockChatInputInteraction({
        userId: 'user-1',
        options: { subcommand: 'register', strings: { name: '   ' } },
      });
      await handleResourceCommand(blank.interaction, context);
      assert.match(replyContent(blank.replyCalls[0]), /between 1 and 100 characters/);

      const ok = createMockChatInputInteraction({
        userId: 'user-1',
        options: { subcommand: 'register', strings: { name: 'Prod Vault' } },
      });
      await handleResourceCommand(ok.interaction, context);
      assert.match(replyContent(ok.replyCalls[0]), /Resource Registered/);
      assert.match(replyContent(ok.replyCalls[0]), /Prod Vault/);
      assert.match(replyContent(ok.replyCalls[0]), /\|\|```text\n[\s\S]+\n```\|\|/);

      mock.method(services.resource, 'createResource', async () => {
        throw new Error('DB unavailable');
      });
      const fail = createMockChatInputInteraction({
        userId: 'user-1',
        options: { subcommand: 'register', strings: { name: 'Fail Vault' } },
      });
      await handleResourceCommand(fail.interaction, context);
      assert.match(replyContent(fail.replyCalls[0]), /Failed to register resource/);
    });

    it('lists owned/guarded resources, handles empty state, and reports orphaned guardianships', async () => {
      const { context, repositories } = createContext();

      const empty = createMockChatInputInteraction({
        userId: 'user-empty',
        options: { subcommand: 'list' },
      });
      await handleResourceCommand(empty.interaction, context);
      assert.match(
        replyContent(empty.replyCalls[0]),
        /You do not own or guard any resources yet\./
      );

      // Orphaned guardianship: guardian row exists without backing resource
      repositories.guardians.findByUserId = async (userId: string) =>
        userId === 'user-orphan'
          ? [
              {
                id: 'g-orphan',
                resourceId: 'missing-res',
                discordUserId: 'user-orphan',
                role: 'OWNER',
                createdAt: new Date(),
              },
            ]
          : [];
      const orphan = createMockChatInputInteraction({
        userId: 'user-orphan',
        options: { subcommand: 'list' },
      });
      await handleResourceCommand(orphan.interaction, context);
      assert.match(
        replyContent(orphan.replyCalls[0]),
        /You do not own or guard any resources \(orphaned records found\)\./
      );
    });

    it('filters stale linked OWNER rows in /resource list and passes typed principal in /resource fields add', async () => {
      const { context, repositories, services } = createContext();
      const project = await services.ports.createProject(createDiscordPrincipal('real-owner'), {
        name: 'Linked Proj',
      });
      const env = await services.ports.createEnvironment(createDiscordPrincipal('real-owner'), {
        projectId: project.id,
        name: 'Prod',
        slug: 'prod',
      });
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

      const runList = async (userId: string): Promise<string> => {
        const handle = createMockChatInputInteraction({
          id: `list-${userId}`,
          userId,
          options: { subcommand: 'list' },
        });
        await handleResourceCommand(handle.interaction, context);
        return replyContent(handle.replyCalls[0]);
      };

      assert.match(await runList('stale-owner'), /do not own or guard any resources/i);
      assert.match(await runList('real-owner'), new RegExp(linkedResId));
      assert.match(await runList('real-guardian'), new RegExp(linkedResId));

      const addHandle = createMockChatInputInteraction({
        id: 'add-corr-1',
        userId: 'real-owner',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'add',
          strings: {
            'resource-id': linkedResId,
            name: 'DB_URL',
            value: 'postgres://secret',
          },
        },
      });
      await handleResourceCommand(addHandle.interaction, context);
      assert.match(replyContent(addHandle.replyCalls[0]), /Secret Field Saved/i);
      const saved = await repositories.resourceFields.findByResourceAndName(linkedResId, 'DB_URL');
      assert.equal(saved?.value, 'postgres://secret');
    });
  });

  describe('/resource fields', () => {
    it('lists fields for owner, handles empty list, and denies unauthorized users', async () => {
      const { context, services } = createContext();
      const owner = createDiscordPrincipal('owner-1');
      const { resource } = await services.resource.createResource('Field Vault', owner);

      const emptyList = createMockChatInputInteraction({
        userId: 'owner-1',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'list',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(emptyList.interaction, context);
      assert.match(replyContent(emptyList.replyCalls[0]), /No fields found/);

      await services.resource.createField(resource.id, 'API_TOKEN', 'secret-val', owner);

      const populated = createMockChatInputInteraction({
        userId: 'owner-1',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'list',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(populated.interaction, context);
      assert.match(replyContent(populated.replyCalls[0]), /API_TOKEN/);
      assert.equal(replyContent(populated.replyCalls[0]).includes('secret-val'), false);

      const stranger = createMockChatInputInteraction({
        userId: 'stranger-1',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'list',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(stranger.interaction, context);
      assert.doesNotMatch(replyContent(stranger.replyCalls[0]), /API_TOKEN/);
    });

    it('does not let an explicit Guardian create, reveal, or delete secret fields directly', async () => {
      const { context, repositories } = createContext();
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

      const client = createMockDiscordClient({
        fetchUser: async () => ({ createDM: async () => ({ send: async () => undefined }) }),
      });

      const runField = async (subcommand: 'add' | 'get' | 'remove') => {
        const handle = createMockChatInputInteraction({
          userId: guardianId,
          client,
          options: {
            subcommandGroup: 'fields',
            subcommand,
            strings: {
              'resource-id': resourceId,
              name: subcommand === 'add' ? 'NEW_FIELD' : 'EXISTING',
              value: 'must-not-write',
            },
          },
        });
        await handleResourceCommand(handle.interaction, context);
        return {
          content: replyContent(handle.replyCalls[0]),
          dmCount: handle.userHandle.dmCalls.length,
        };
      };

      const addRes = await runField('add');
      const getRes = await runField('get');
      const removeRes = await runField('remove');

      assert.match(addRes.content, /do not have permission to add fields/i);
      assert.match(getRes.content, /Access Request Submitted/i);
      assert.match(getRes.content, /<t:\d+:R>/);
      assert.match(removeRes.content, /do not have permission to remove fields/i);
      assert.equal(getRes.dmCount, 0);
      assert.equal(
        await repositories.resourceFields.findByResourceAndName(resourceId, 'NEW_FIELD'),
        null
      );
      assert.ok(await repositories.resourceFields.findByResourceAndName(resourceId, 'EXISTING'));
    });

    it('delivers >4KB secret containing || and backtick runs without truncation or exceeding 2000 chars', async () => {
      const { context, services } = createContext();
      const owner = createDiscordPrincipal('owner-big-secret');
      const { resource } = await services.resource.createResource('Big Vault', owner);
      const trickyValue = `${'x'.repeat(1890)}||${'`'.repeat(10)}z`.repeat(3);
      await services.resource.createField(resource.id, 'BIG_KEY', trickyValue, owner);

      const handle = createMockChatInputInteraction({
        userId: 'owner-big-secret',
        options: {
          subcommandGroup: 'fields',
          subcommand: 'get',
          strings: { 'resource-id': resource.id, name: 'BIG_KEY' },
        },
      });
      await handleResourceCommand(handle.interaction, context);

      assert.match(replyContent(handle.replyCalls[0]), /Sent to your DMs/);
      assert.ok(handle.userHandle.dmCalls.length >= 4);
      const chunkMessages = handle.userHandle.dmCalls.slice(1);
      const reconstructed = chunkMessages
        .map((payload) => {
          const text = extractDiscordText(payload);
          assert.ok(text.length <= 2000, `DM chunk exceeded 2000 chars: ${text.length}`);
          const match = /^(`{3,})text\n([\s\S]*)\n\1(?:\n_.*_)?$/.exec(text);
          const spoilerMatch = /^\|\|(`{3,})text\n([\s\S]*)\n\1\|\|$/.exec(text);
          const inner = match?.[2] ?? spoilerMatch?.[2];
          assert.ok(inner !== undefined, `Unexpected chunk format: ${text.slice(0, 60)}`);
          return inner;
        })
        .join('');
      assert.equal(reconstructed, trickyValue);
    });
  });

  describe('/resource 2fa link, unlink, get', () => {
    it('links a consented TOTP account, DMs code to owner, rate-limits, and unlinks cleanly', async () => {
      const { context, services } = createContext();
      const owner = createDiscordPrincipal('owner-2fa');
      const { resource } = await services.resource.createResource('OTP Vault', owner);
      const account = await services.resource.createTOTPAccount(
        { ownerDiscordUserId: 'owner-2fa', accountName: 'Corp OTP', secret: 'JBSWY3DPEHPK3PXP' },
        owner
      );
      const consent = await services.resource.createTOTPLinkConsent(
        account.id,
        resource.id,
        owner,
        'owner-2fa',
        {
          allowDelegation: true,
          allowedOperations: ['totp.code.read'],
          allowedAuthFamilies: ['DISCORD'],
          allowedAudiences: ['purrmission-bot'],
          maxGrantTtlSeconds: 300,
        }
      );

      // Link
      const linkHandle = createMockChatInputInteraction({
        userId: 'owner-2fa',
        options: {
          subcommandGroup: '2fa',
          subcommand: 'link',
          strings: {
            'resource-id': resource.id,
            account: account.id,
            'consent-id': consent.id,
          },
        },
      });
      await handleResourceCommand(linkHandle.interaction, context);
      assert.match(replyContent(linkHandle.replyCalls[0]), /2FA Account Linked/);

      // Get (DM code)
      mock.method(rateLimiter, 'check', () => true);
      const getHandle = createMockChatInputInteraction({
        userId: 'owner-2fa',
        options: {
          subcommandGroup: '2fa',
          subcommand: 'get',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(getHandle.interaction, context);
      assert.match(replyContent(getHandle.replyCalls[0]), /Sent to your DMs/);
      assert.equal(getHandle.userHandle.dmCalls.length, 1);
      const dmText = extractDiscordText(getHandle.userHandle.dmCalls[0]);
      assert.match(dmText, /\|\|`\d{6}`\|\|/);
      assert.match(dmText, /<t:\d+:R>/);

      // Rate-limited
      mock.method(rateLimiter, 'check', () => false);
      const limitedHandle = createMockChatInputInteraction({
        userId: 'owner-2fa',
        options: {
          subcommandGroup: '2fa',
          subcommand: 'get',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(limitedHandle.interaction, context);
      assert.match(replyContent(limitedHandle.replyCalls[0]), /Rate limit exceeded/);

      // Unlink
      const unlinkHandle = createMockChatInputInteraction({
        userId: 'owner-2fa',
        options: {
          subcommandGroup: '2fa',
          subcommand: 'unlink',
          strings: { 'resource-id': resource.id },
        },
      });
      await handleResourceCommand(unlinkHandle.interaction, context);
      assert.match(replyContent(unlinkHandle.replyCalls[0]), /2FA Account Unlinked/);
      assert.equal(await services.resource.hasLinkedTOTP(resource.id), false);
    });
  });
});
