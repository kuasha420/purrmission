import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  twoFaCommand,
  handle2FACommand,
  handleTwoFaAutocomplete,
  handle2FAAutocomplete,
  handleAdd2FA,
  handleList2FA,
  handleGet2FA,
  handleUpdate2FA,
  data,
  execute,
  autocomplete,
} from './twoFa.js';
import type { CommandContext } from './context.js';
import type { TOTPAccount } from '../../domain/models.js';
import { createInMemoryRepositories } from '../../domain/repositories.mock.js';
import { createServices } from '../../domain/services.js';
import { AccessDeniedError } from '../../domain/auth.js';
import { rateLimiter } from '../../infra/rateLimit.js';
import {
  createMockAutocompleteInteraction,
  createMockChatInputInteraction,
  createMockUser,
  extractDiscordText,
} from '../../test/discordMock.js';

function replyInfo(payload: unknown): { content: string; ephemeral?: boolean } {
  const ephemeral =
    payload && typeof payload === 'object'
      ? (payload as { ephemeral?: boolean }).ephemeral
      : undefined;
  return { content: extractDiscordText(payload), ephemeral };
}

describe('twoFa command module', () => {
  let repositories: ReturnType<typeof createInMemoryRepositories>;
  let services: ReturnType<typeof createServices>;
  let context: CommandContext;

  beforeEach(() => {
    repositories = createInMemoryRepositories();
    services = createServices({ repositories });
    context = { repositories, services };
  });

  afterEach(() => {
    mock.restoreAll();
  });

  async function seedAccount(overrides: Partial<TOTPAccount> = {}): Promise<TOTPAccount> {
    return repositories.totp.create({
      ownerDiscordUserId: overrides.ownerDiscordUserId ?? 'user-123',
      accountName: overrides.accountName ?? 'Google',
      secret: overrides.secret ?? 'JBSWY3DPEHPK3PXP',
      issuer: overrides.issuer,
      backupKey: overrides.backupKey,
    });
  }

  describe('Builder Definition', () => {
    it('registers add, list, get, update subcommands with uri option on add', () => {
      assert.equal(twoFaCommand.name, '2fa');
      assert.equal(twoFaCommand.description, 'Manage 2FA accounts');
      assert.equal(data.name, '2fa');

      const json = twoFaCommand.toJSON();
      assert.equal(json.options?.length, 4);
      const addSub = json.options?.find((opt) => opt.name === 'add');
      assert.ok(addSub && 'options' in addSub);
      assert.ok(addSub.options?.find((opt) => opt.name === 'uri'));
    });
  });

  describe('Router (handle2FACommand / execute)', () => {
    it('delegates add subcommand via handle2FACommand and execute alias', async () => {
      const first = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'add',
          strings: { account: 'Google', mode: 'secret', secret: 'JBSWY3DPEHPK3PXP' },
        },
      });
      await handle2FACommand(first.interaction, context);
      assert.ok(await repositories.totp.findMetadataByOwnerAndName('user-123', 'Google'));

      const second = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'add',
          strings: { account: 'GitHub', mode: 'secret', secret: 'JBSWY3DPEHPK3PXP' },
        },
      });
      await execute(second.interaction, context);
      assert.ok(await repositories.totp.findMetadataByOwnerAndName('user-123', 'GitHub'));
    });

    it('handles unknown subcommand', async () => {
      const handle = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'unknown_sub' },
      });
      await handle2FACommand(handle.interaction, context);
      assert.equal(handle.replyCalls.length, 1);
      const reply = replyInfo(handle.replyCalls[0]);
      assert.match(reply.content, /Unknown subcommand: `?unknown_sub`?/);
      assert.equal(reply.ephemeral, true);
    });
  });

  describe('handleAdd2FA', () => {
    it('adds account via URI mode and rejects missing uri', async () => {
      const ok = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'add',
          strings: {
            account: 'GitHub',
            mode: 'uri',
            uri: 'otpauth://totp/GitHub:user?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
          },
        },
      });
      await handleAdd2FA(ok.interaction, context);
      assert.ok(await repositories.totp.findMetadataByOwnerAndName('user-123', 'GitHub'));
      assert.equal(replyInfo(ok.replyCalls[0]).ephemeral, true);
      assert.match(replyInfo(ok.replyCalls[0]).content, /GitHub/);

      const missing = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'add', strings: { account: 'GitHub', mode: 'uri' } },
      });
      await handleAdd2FA(missing.interaction, context);
      assert.match(replyInfo(missing.replyCalls[0]).content, /Missing URI/i);
    });

    it('adds account via secret mode with optional issuer and rejects missing secret', async () => {
      const ok = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'add',
          strings: {
            account: 'AWS',
            mode: 'secret',
            secret: 'JBSWY3DPEHPK3PXP',
            issuer: 'Amazon',
          },
        },
      });
      await handleAdd2FA(ok.interaction, context);
      assert.match(replyInfo(ok.replyCalls[0]).content, /🔒 Personal/);

      const missing = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'add', strings: { account: 'AWS', mode: 'secret' } },
      });
      await handleAdd2FA(missing.interaction, context);
      assert.match(replyInfo(missing.replyCalls[0]).content, /Missing Secret/i);
    });

    it('handles QR mode stub, unsupported mode, and creation errors', async () => {
      const qr = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'add', strings: { account: 'Test', mode: 'qr' } },
      });
      await handleAdd2FA(qr.interaction, context);
      assert.match(replyInfo(qr.replyCalls[0]).content, /not implemented yet/i);

      const bad = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'add', strings: { account: 'Test', mode: 'invalid' } },
      });
      await handleAdd2FA(bad.interaction, context);
      assert.match(replyInfo(bad.replyCalls[0]).content, /Unsupported Mode/i);

      mock.method(services.resource, 'createTOTPAccount', async () => {
        throw new Error('Database connection failed');
      });
      const fail = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'add',
          strings: { account: 'Test', mode: 'secret', secret: 'JBSWY3DPEHPK3PXP' },
        },
      });
      await handleAdd2FA(fail.interaction, context);
      assert.match(replyInfo(fail.replyCalls[0]).content, /Failed to add 2FA account/i);
    });
  });

  describe('handleList2FA', () => {
    it('lists personal accounts and handles zero accounts', async () => {
      const empty = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'list' },
      });
      await handleList2FA(empty.interaction, context);
      assert.match(replyInfo(empty.replyCalls[0]).content, /You don't have any 2FA accounts yet\./);

      await seedAccount({ accountName: 'Google', issuer: 'Alphabet' });
      await seedAccount({ accountName: 'AWS' });

      const populated = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'list' },
      });
      await handleList2FA(populated.interaction, context);
      const content = replyInfo(populated.replyCalls[0]).content;
      assert.match(content, /Your 2FA Accounts/);
      assert.match(content, /Google/);
      assert.match(content, /Alphabet/);
      assert.match(content, /AWS/);
    });
  });

  describe('handleGet2FA', () => {
    it('enforces rate limits and records denial audit event', async () => {
      const auditLogSpy = mock.method(services.audit, 'log', async () => undefined);
      mock.method(rateLimiter, 'check', () => false);

      const handle = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'get', strings: { account: 'Google' } },
      });
      await handleGet2FA(handle.interaction, context);
      assert.match(replyInfo(handle.replyCalls[0]).content, /too quickly/);
      assert.equal(auditLogSpy.mock.callCount(), 1);
    });

    it('returns error if account not found', async () => {
      mock.method(rateLimiter, 'check', () => true);

      const handle = createMockChatInputInteraction({
        userId: 'user-123',
        options: { subcommand: 'get', strings: { account: 'NonExistent' } },
      });
      await handleGet2FA(handle.interaction, context);
      assert.match(replyInfo(handle.replyCalls[0]).content, /No matching 2FA account found/);
    });

    it('DMs backup key when present, errors when missing, and handles DM failure', async () => {
      mock.method(rateLimiter, 'check', () => true);
      await seedAccount({ accountName: 'Google', backupKey: 'BACKUP-1234' });

      const ok = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'get',
          strings: { account: 'Google' },
          booleans: { backup: true },
        },
      });
      await handleGet2FA(ok.interaction, context);
      assert.equal(ok.userHandle.dmCalls.length, 1);
      assert.match(extractDiscordText(ok.userHandle.dmCalls[0]), /\|\|`BACKUP-1234`\|\|/);
      assert.match(replyInfo(ok.replyCalls[0]).content, /Sent to your DMs/);

      await seedAccount({ accountName: 'NoBackup' });
      const missingBackup = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'get',
          strings: { account: 'NoBackup' },
          booleans: { backup: true },
        },
      });
      await handleGet2FA(missingBackup.interaction, context);
      assert.match(replyInfo(missingBackup.replyCalls[0]).content, /No backup key found for/);

      // Also verify personal TOTP code DM uses spoilerCode + live <t:unix:R> timestamp
      const totpOk = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'get',
          strings: { account: 'Google' },
        },
      });
      await handleGet2FA(totpOk.interaction, context);
      assert.equal(totpOk.userHandle.dmCalls.length, 1);
      const totpText = extractDiscordText(totpOk.userHandle.dmCalls[0]);
      assert.match(totpText, /\|\|`\d{6}`\|\|/);
      assert.match(totpText, /<t:\d+:R>/);

      const closedDmUser = createMockUser({
        id: 'user-123',
        createDM: async () => {
          throw new Error('DMs disabled');
        },
      }).user;
      const dmFail = createMockChatInputInteraction({
        user: closedDmUser,
        options: {
          subcommand: 'get',
          strings: { account: 'Google' },
          booleans: { backup: true },
        },
      });
      await handleGet2FA(dmFail.interaction, context);
      assert.match(replyInfo(dmFail.replyCalls[0]).content, /couldn't send you a DM/);
    });

    it('delivers >4KB backup key with || and backticks via chunked DMs without truncation', async () => {
      mock.method(rateLimiter, 'check', () => true);
      const largeBackupKey = `${'k'.repeat(1885)}||${'`'.repeat(8)}q`.repeat(3);
      await seedAccount({ accountName: 'HugeBackup', backupKey: largeBackupKey });

      const ok = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'get',
          strings: { account: 'HugeBackup' },
          booleans: { backup: true },
        },
      });
      await handleGet2FA(ok.interaction, context);

      assert.match(replyInfo(ok.replyCalls[0]).content, /Sent to your DMs/);
      assert.ok(ok.userHandle.dmCalls.length >= 4);
      const chunkMessages = ok.userHandle.dmCalls.slice(1);
      const reconstructed = chunkMessages
        .map((payload) => {
          const text = extractDiscordText(payload);
          assert.ok(text.length <= 2000, `Backup DM chunk exceeded 2000 chars: ${text.length}`);
          const match = /^(`{3,})text\n([\s\S]*)\n\1(?:\n_.*_)?$/.exec(text);
          const spoilerMatch = /^\|\|(`{3,})text\n([\s\S]*)\n\1\|\|$/.exec(text);
          const inner = match?.[2] ?? spoilerMatch?.[2];
          assert.ok(inner !== undefined, `Unexpected chunk format: ${text.slice(0, 60)}`);
          return inner;
        })
        .join('');
      assert.equal(reconstructed, largeBackupKey);
    });
  });

  describe('handleUpdate2FA', () => {
    it('returns error if account is missing or not owned', async () => {
      const handle = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'update',
          strings: { account: 'NonExistent', backup_key: 'NEW-KEY' },
        },
      });
      await handleUpdate2FA(handle.interaction, context);
      assert.match(replyInfo(handle.replyCalls[0]).content, /not found or not owned/);
    });

    it('updates backup key successfully for owner', async () => {
      const acc = await seedAccount({ accountName: 'MyAccount' });
      const handle = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'update',
          strings: { account: 'MyAccount', backup_key: 'NEW-KEY-123' },
        },
      });
      await handleUpdate2FA(handle.interaction, context);
      assert.match(replyInfo(handle.replyCalls[0]).content, /Backup Key Updated/);
      assert.equal((await repositories.totp.findById(acc.id))?.backupKey, 'NEW-KEY-123');
    });

    it('propagates unexpected update failures while mapping AccessDeniedError cleanly', async () => {
      const operationalFailure = new Error('database unavailable');
      mock.method(services.resource, 'updateTOTPBackupKey', async () => {
        throw operationalFailure;
      });
      const fail = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'update',
          strings: { account: 'MyAccount', backup_key: 'NEW-KEY' },
        },
      });
      await assert.rejects(handleUpdate2FA(fail.interaction, context), operationalFailure);
      assert.equal(fail.replyCalls.length, 0);

      mock.method(services.resource, 'updateTOTPBackupKey', async () => {
        throw new AccessDeniedError('denied');
      });
      const denied = createMockChatInputInteraction({
        userId: 'user-123',
        options: {
          subcommand: 'update',
          strings: { account: 'TeamAccount', backup_key: 'NEW-KEY' },
        },
      });
      await handleUpdate2FA(denied.interaction, context);
      assert.match(replyInfo(denied.replyCalls[0]).content, /not found/);
    });
  });

  describe('Autocomplete', () => {
    it('ignores unsupported subcommands and non-account focused options', async () => {
      const wrongSub = createMockAutocompleteInteraction({
        userId: 'user-123',
        options: { subcommand: 'add', focused: { name: 'account', value: '' } },
      });
      await handleTwoFaAutocomplete(wrongSub.interaction, context);
      await handle2FAAutocomplete(wrongSub.interaction, context);
      await autocomplete(wrongSub.interaction, context);
      assert.equal(wrongSub.respondCalls.length, 0);

      const wrongOpt = createMockAutocompleteInteraction({
        userId: 'user-123',
        options: { subcommand: 'get', focused: { name: 'other', value: '' } },
      });
      await handleTwoFaAutocomplete(wrongOpt.interaction, context);
      assert.equal(wrongOpt.respondCalls.length, 0);
    });

    it('responds with matching personal account choices only', async () => {
      await seedAccount({
        accountName: 'Google-Personal',
        issuer: 'Alphabet',
        ownerDiscordUserId: 'user-123',
      });
      await seedAccount({ accountName: 'AWS', ownerDiscordUserId: 'user-123' });
      await seedAccount({ accountName: 'Google-Other', ownerDiscordUserId: 'other-user' });

      const handle = createMockAutocompleteInteraction({
        userId: 'user-123',
        options: { subcommand: 'get', focused: { name: 'account', value: 'alpha' } },
      });
      await handleTwoFaAutocomplete(handle.interaction, context);
      assert.equal(handle.respondCalls.length, 1);
      assert.equal(handle.respondCalls[0].length, 1);
      assert.equal(handle.respondCalls[0][0].name, 'Google-Personal (Alphabet)');
      assert.equal(handle.respondCalls[0][0].value, 'Google-Personal');

      const awsHandle = createMockAutocompleteInteraction({
        userId: 'user-123',
        options: { subcommand: 'get', focused: { name: 'account', value: 'aws' } },
      });
      await handleTwoFaAutocomplete(awsHandle.interaction, context);
      assert.equal(awsHandle.respondCalls[0]?.[0]?.name, 'AWS');
    });
  });
});
