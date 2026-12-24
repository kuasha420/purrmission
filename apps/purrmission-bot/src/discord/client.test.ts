import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Events } from 'discord.js';
import { createInMemoryRepositories } from '../domain/repositories.mock.js';
import { createServices } from '../domain/services.js';
import {
  createMockAutocompleteInteraction,
  createMockButtonInteraction,
  createMockChatInputInteraction,
} from '../test/discordMock.js';
import { createDiscordClient } from './client.js';
import { handleAutocomplete, handleSlashCommand } from './commands/index.js';

function textOf(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object' && 'content' in payload) {
    return String((payload as { content?: unknown }).content ?? '');
  }
  return '';
}

describe('Discord client & command router', () => {
  function setup() {
    const repositories = createInMemoryRepositories();
    const services = createServices({ repositories });
    const client = createDiscordClient({ services, repositories });
    return { repositories, services, client };
  }

  async function emitInteraction(
    client: ReturnType<typeof createDiscordClient>,
    interaction: unknown
  ) {
    const listeners = client.listeners(Events.InteractionCreate);
    assert.equal(listeners.length, 1);
    await (listeners[0] as (arg: unknown) => Promise<void>)(interaction);
  }

  it('dispatches slash commands, autocomplete, and purrmission buttons; ignores foreign buttons', async () => {
    const { client, services } = setup();

    // Slash command (/project member list on missing project verifies routing)
    const slash = createMockChatInputInteraction({
      commandName: 'project',
      userId: 'user-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'list',
        strings: { project_id: 'no-such-proj' },
      },
    });
    await emitInteraction(client, slash.interaction);
    assert.equal(slash.deferReplyCalls.length, 1);
    assert.match(textOf(slash.editReplyCalls[0]), /Project not found/);

    // Autocomplete (/2fa get)
    const auto = createMockAutocompleteInteraction({
      commandName: '2fa',
      userId: 'user-1',
      options: {
        subcommand: 'get',
        focused: { name: 'account', value: '' },
      },
    });
    await emitInteraction(client, auto.interaction);
    assert.deepEqual(auto.respondCalls, [[]]);

    // Purrmission button (malformed triggers validation reply via button handler)
    const button = createMockButtonInteraction({
      customId: 'purrmission:bogus:req-1',
    });
    await emitInteraction(client, button.interaction);
    assert.match(textOf(button.replyCalls[0]), /Invalid button action/);

    // Foreign button is ignored completely
    const foreign = createMockButtonInteraction({
      customId: 'other-bot:action:123',
    });
    await emitInteraction(client, foreign.interaction);
    assert.equal(foreign.replyCalls.length, 0);
    assert.equal(foreign.followUpCalls.length, 0);
    assert.equal(foreign.getDeferUpdateCount(), 0);

    // Keep unused warning quiet
    assert.ok(services);
  });

  it('falls back to reply for unreplied interactions and followUp for replied/deferred on error', async () => {
    const { client, repositories } = setup();
    repositories.totp.findMetadataByOwnerDiscordUserId = async () => {
      throw new Error('forced failure');
    };

    const unreplied = createMockChatInputInteraction({
      commandName: '2fa',
      userId: 'user-1',
      replied: false,
      deferred: false,
      options: { subcommand: 'list' },
    });
    await emitInteraction(client, unreplied.interaction);
    assert.equal(unreplied.replyCalls.length, 1);
    assert.equal(unreplied.followUpCalls.length, 0);
    assert.match(textOf(unreplied.replyCalls[0]), /error occurred while processing/);

    const deferred = createMockChatInputInteraction({
      commandName: '2fa',
      userId: 'user-1',
      deferred: true,
      options: { subcommand: 'list' },
    });
    await emitInteraction(client, deferred.interaction);
    assert.equal(deferred.replyCalls.length, 0);
    assert.equal(deferred.followUpCalls.length, 1);
    assert.match(textOf(deferred.followUpCalls[0]), /error occurred while processing/);

    const replied = createMockChatInputInteraction({
      commandName: '2fa',
      userId: 'user-1',
      replied: true,
      options: { subcommand: 'list' },
    });
    await emitInteraction(client, replied.interaction);
    assert.equal(replied.replyCalls.length, 0);
    assert.equal(replied.followUpCalls.length, 1);
    assert.match(textOf(replied.followUpCalls[0]), /error occurred while processing/);
  });

  it('replies with Unknown command in handleSlashCommand and safely ignores unsupported autocomplete', async () => {
    const { services, repositories } = setup();
    const unknown = createMockChatInputInteraction({
      commandName: 'nonexistent',
    });
    await handleSlashCommand(unknown.interaction, { services, repositories });
    assert.match(textOf(unknown.replyCalls[0]), /Unknown command: nonexistent/);

    const noAuto = createMockAutocompleteInteraction({
      commandName: 'project',
    });
    await handleAutocomplete(noAuto.interaction, { services, repositories });
    assert.equal(noAuto.respondCalls.length, 0);
  });
});
