/**
 * Handler for /resource command.
 *
 * Manages resources, resource fields (add, list, get, remove) and 2FA linking.
 */

import {
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type AutocompleteInteraction,
  type SlashCommandSubcommandGroupBuilder,
} from 'discord.js';

import type { CommandContext } from './context.js';
import { env } from '../../config/env.js';
import { handleResourceIdAutocomplete } from './resourceAutocomplete.js';

import { MAX_RESOURCE_NAME_LENGTH, hasResourceCapability } from './resource/helpers.js';
import { DISCORD_LIMITS, embedReply, errorEmbed, inlineCode, truncate } from '../ui/format.js';
import {
  handleFieldsAdd,
  handleFieldsGet,
  handleFieldsList,
  handleFieldsRemove,
} from './resource/subcommands/fields.js';
import { handleResourceList } from './resource/subcommands/list.js';
import { handleRegisterResource } from './resource/subcommands/register.js';
import { handleGet2FA, handleLink2FA, handleUnlink2FA } from './resource/subcommands/totp.js';

/**
 * The /resource top-level command.
 */
export const resourceCommand = new SlashCommandBuilder()
  .setName('resource')
  .setDescription('Manage resources and their fields')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('register')
      .setDescription('Register a new protected resource')
      .addStringOption((option) =>
        option
          .setName('name')
          .setDescription('Name for the new resource')
          .setRequired(true)
          .setMaxLength(MAX_RESOURCE_NAME_LENGTH)
      )
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('list').setDescription('List all resources you own or represent')
  )
  .addSubcommandGroup((group: SlashCommandSubcommandGroupBuilder) =>
    group
      .setName('fields')
      .setDescription('Manage resource fields')
      .addSubcommand((subcommand) =>
        subcommand
          .setName('add')
          .setDescription('Add a field to a resource')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((option) =>
            option.setName('name').setDescription('Field name (e.g. "password")').setRequired(true)
          )
          .addStringOption((option) =>
            option
              .setName('value')
              .setDescription('Field value (will be encrypted)')
              .setRequired(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('list')
          .setDescription('List all fields on a resource')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('get')
          .setDescription('Reveal a secret field via DM (or request guardian approval)')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Field name')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('remove')
          .setDescription('Remove a field from a resource')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Field name to remove')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
  )
  .addSubcommandGroup((group: SlashCommandSubcommandGroupBuilder) =>
    group
      .setName('2fa')
      .setDescription('Manage linked 2FA accounts')
      .addSubcommand((subcommand) =>
        subcommand
          .setName('link')
          .setDescription('Link a 2FA account to this resource')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((option) =>
            option
              .setName('account')
              .setDescription('2FA account name to link')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((option) =>
            option
              .setName('consent-id')
              .setDescription('One-time link consent issued by the 2FA account owner')
              .setRequired(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('unlink')
          .setDescription('Unlink 2FA account from this resource')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('get')
          .setDescription('Get the linked 2FA code via DM (or request guardian approval)')
          .addStringOption((option) =>
            option
              .setName('resource-id')
              .setDescription('ID of the resource')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
  );

/**
 * Handle /resource subcommands.
 */
export async function handleResourceCommand(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const subcommandGroup = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand();

  // Only field commands require ENCRYPTION_KEY
  const isFieldCommand = subcommandGroup === 'fields';
  if (isFieldCommand && !env.ENCRYPTION_KEY) {
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Feature Disabled',
          `Resource field commands are disabled. ${inlineCode('ENCRYPTION_KEY')} is not configured.`
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  switch (subcommandGroup) {
    case null:
      switch (subcommand) {
        case 'register':
          await handleRegisterResource(interaction, context);
          break;
        case 'list':
          await handleResourceList(interaction, context);
          break;
        default:
          await interaction.reply(
            embedReply(
              errorEmbed('❌ Unknown Subcommand', `Unknown subcommand: ${inlineCode(subcommand)}`),
              { ephemeral: true }
            )
          );
      }
      break;
    case 'fields':
      switch (subcommand) {
        case 'add':
          await handleFieldsAdd(interaction, context);
          break;
        case 'list':
          await handleFieldsList(interaction, context);
          break;
        case 'get':
          await handleFieldsGet(interaction, context);
          break;
        case 'remove':
          await handleFieldsRemove(interaction, context);
          break;
        default:
          await interaction.reply(
            embedReply(
              errorEmbed(
                '❌ Unknown Subcommand',
                `Unknown resource fields subcommand: ${inlineCode(subcommand)}`
              ),
              { ephemeral: true }
            )
          );
      }
      break;
    case '2fa':
      switch (subcommand) {
        case 'link':
          await handleLink2FA(interaction, context);
          break;
        case 'unlink':
          await handleUnlink2FA(interaction, context);
          break;
        case 'get':
          await handleGet2FA(interaction, context);
          break;
        default:
          await interaction.reply(
            embedReply(
              errorEmbed(
                '❌ Unknown Subcommand',
                `Unknown resource 2fa subcommand: ${inlineCode(subcommand)}`
              ),
              { ephemeral: true }
            )
          );
      }
      break;
    default:
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Unknown Subcommand Group',
            `Unknown subcommand group: ${inlineCode(String(subcommandGroup))}`
          ),
          { ephemeral: true }
        )
      );
  }
}

/**
 * Handle autocomplete for resource commands.
 */
export async function handleResourceAutocomplete(
  interaction: AutocompleteInteraction,
  context: CommandContext
): Promise<void> {
  const subcommandGroup = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (await handleResourceIdAutocomplete(interaction, context)) {
    return;
  }

  const focusedOption = interaction.options.getFocused(true);

  if (subcommandGroup === 'fields' && ['get', 'remove'].includes(subcommand ?? '')) {
    if (focusedOption.name !== 'name') {
      await interaction.respond([]);
      return;
    }

    // Autocomplete field names for the given resource (authorized metadata-only; zero decryption)
    const resourceId = interaction.options.getString('resource-id');
    if (!resourceId) {
      await interaction.respond([]);
      return;
    }

    const canReadMetadata = await hasResourceCapability(
      context,
      resourceId,
      interaction.user.id,
      'secret.metadata.read',
      undefined,
      interaction.id
    );
    if (!canReadMetadata) {
      await interaction.respond([]);
      return;
    }

    const { resourceFields } = context.repositories;
    const fields = await resourceFields.findMetadataByResourceId(resourceId);

    const query = focusedOption.value.toLowerCase();
    const filtered = fields.filter((f) => f.name.toLowerCase().includes(query));

    await interaction.respond(
      filtered.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((f) => ({
        name: truncate(f.name, DISCORD_LIMITS.AUTOCOMPLETE_NAME),
        value: f.name,
      }))
    );
    return;
  }

  if (subcommandGroup === '2fa' && subcommand === 'link' && focusedOption.name === 'account') {
    // Link consent can only be issued by the personal account owner, so expose metadata for the
    // acting user's accounts only. Global/shared TOTP authority was removed by the custody model.
    const userId = interaction.user.id;
    const { totp } = context.repositories;
    const accounts = await totp.findMetadataByOwnerDiscordUserId(userId);

    const query = focusedOption.value.toLowerCase();
    const filtered = accounts.filter(
      (a) =>
        a.accountName.toLowerCase().includes(query) ||
        (a.issuer?.toLowerCase().includes(query) ?? false)
    );

    await interaction.respond(
      filtered.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((a) => ({
        name: truncate(
          a.issuer ? `${a.accountName} (${a.issuer})` : a.accountName,
          DISCORD_LIMITS.AUTOCOMPLETE_NAME
        ),
        value: a.id,
      }))
    );
    return;
  }

  await interaction.respond([]);
}
