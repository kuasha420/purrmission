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
import { logger } from '../../logging/logger.js';
import { env } from '../../config/env.js';
import type { Capability } from '../../domain/models.js';
import { rateLimiter } from '../../infra/rateLimit.js';
import { getValidGuardianAssignmentsForUser, hasCapability } from '../../domain/policy.js';
import { handleResourceIdAutocomplete } from './resourceAutocomplete.js';
import { createDiscordPrincipal } from '../../domain/principal.js';

const MAX_RESOURCE_NAME_LENGTH = 100;
const OPAQUE_RESOURCE_DENIAL = '❌ Resource not found or you do not have access.';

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
          .setDescription('Get a field value from a resource')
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
          .setDescription('Get the linked 2FA code for this resource')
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
    await interaction.reply({
      content: '❌ Resource field commands are disabled. The `ENCRYPTION_KEY` is not configured.',
      ephemeral: true,
    });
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
          await interaction.reply({
            content: `Unknown subcommand: ${subcommand}`,
            ephemeral: true,
          });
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
          await interaction.reply({
            content: `Unknown resource fields subcommand: ${subcommand}`,
            ephemeral: true,
          });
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
          await interaction.reply({
            content: `Unknown resource 2fa subcommand: ${subcommand}`,
            ephemeral: true,
          });
      }
      break;
    default:
      await interaction.reply({
        content: `Unknown subcommand group: ${subcommandGroup}`,
        ephemeral: true,
      });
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
      filtered.slice(0, 25).map((f) => ({
        name: f.name,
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
    const filtered = accounts.filter((a) => a.accountName.toLowerCase().includes(query));

    await interaction.respond(
      filtered.slice(0, 25).map((a) => ({
        name: a.accountName,
        value: a.id,
      }))
    );
    return;
  }

  await interaction.respond([]);
}

/**
 * Evaluate an exact Resource capability for a Discord interaction.
 */
async function hasResourceCapability(
  context: CommandContext,
  resourceId: string,
  discordUserId: string,
  capability: Capability,
  fieldName?: string,
  correlationId?: string
): Promise<boolean> {
  const decision = await hasCapability(
    context.repositories,
    createDiscordPrincipal(discordUserId, correlationId),
    capability,
    {
      resourceId,
      ...(fieldName ? { fieldName } : {}),
    }
  );
  return decision.allowed;
}

/**
 * Register a new protected resource and set the caller as the owner.
 */
async function handleRegisterResource(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const name = interaction.options.getString('name', true).trim();
  const userId = interaction.user.id;

  if (name.length === 0 || name.length > MAX_RESOURCE_NAME_LENGTH) {
    await interaction.reply({
      content: `❌ Resource name must be between 1 and ${MAX_RESOURCE_NAME_LENGTH} characters.`,
      ephemeral: true,
    });
    return;
  }

  logger.info('Registering new resource', {
    name,
    ownerId: userId,
    guildId: interaction.guildId,
  });

  try {
    const principal = createDiscordPrincipal(userId, interaction.id);
    const { resource, guardian, plaintextApiKey } = await context.services.resource.createResource(
      name,
      principal
    );

    await interaction.reply({
      content: [
        '✅ **Resource registered successfully!**',
        '',
        `**Name:** ${resource.name}`,
        `**ID:** \`${resource.id}\``,
        `**Mode:** ${resource.mode}`,
        '',
        '⚠️ **API Key (save this - it will only be shown once):**',
        `\`\`\`${plaintextApiKey}\`\`\``,
        '',
        `You have been added as the **OWNER** (Guardian ID: \`${guardian.id}\`).`,
        '',
        'Use `/guardian add` to add more guardians.',
      ].join('\n'),
      ephemeral: true,
    });

    logger.info('Resource registered', { resourceId: resource.id, ownerId: userId });
  } catch (error) {
    logger.error('Failed to register resource', error);

    await interaction.reply({
      content: '❌ Failed to register resource. Please try again.',
      ephemeral: true,
    });
  }
}

/**
 * Add a field to a resource.
 */
async function handleFieldsAdd(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const rawName = interaction.options.getString('name', true);
  const name = rawName.trim();
  const value = interaction.options.getString('value', true);
  const userId = interaction.user.id;

  // Validate field name: 1-64 characters, alphanumeric, hyphens, underscores
  const isValidName = name.length > 0 && name.length <= 64 && /^[A-Za-z0-9_-]+$/.test(name);

  if (!isValidName) {
    await interaction.reply({
      content:
        '❌ Invalid field name. Use 1–64 characters: letters, numbers, hyphens, and underscores only.',
      ephemeral: true,
    });
    return;
  }

  // Validate field value length (max 10KB to prevent abuse)
  const MAX_VALUE_LENGTH = 10 * 1024; // 10KB
  if (value.length > MAX_VALUE_LENGTH) {
    await interaction.reply({
      content: `❌ Field value is too long. Maximum length is ${MAX_VALUE_LENGTH} characters.`,
      ephemeral: true,
    });
    return;
  }

  const { resources, resourceFields } = context.repositories;

  const canWrite = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'secret.write',
    name,
    interaction.id
  );
  if (!canWrite) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to add fields to this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check if field already exists without decrypting secret values
  const existing = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (existing) {
    await interaction.reply({
      content: `❌ A field named \`${name}\` already exists on this resource.`,
      ephemeral: true,
    });
    return;
  }

  try {
    const field = await context.services.resource.createField(
      resourceId,
      name,
      value,
      createDiscordPrincipal(userId, interaction.id)
    );

    logger.info('Resource field created', {
      fieldId: field.id,
      resourceId,
      name,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **Field added successfully!**',
        '',
        `**Resource:** ${resource.name}`,
        `**Field:** \`${field.name}\``,
        '',
        '_The value is encrypted at rest._',
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to add resource field', { error });
    await interaction.reply({
      content: '❌ Failed to add field. Please try again.',
      ephemeral: true,
    });
  }
}

/**
 * List all resources where the user is an Owner or Guardian.
 */
async function handleResourceList(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const userId = interaction.user.id;

  const validAssignments = await getValidGuardianAssignmentsForUser(context.repositories, userId);

  if (validAssignments.length === 0) {
    await interaction.reply({
      content: 'You do not own or guard any resources yet.',
      ephemeral: true,
    });
    return;
  }

  const resourceIds = [...new Set(validAssignments.map((g) => g.resourceId))];
  const resources = await context.repositories.resources.findMetadataManyByIds(resourceIds);

  if (resources.length === 0) {
    await interaction.reply({
      content: 'You do not own or guard any resources (orphaned records found).',
      ephemeral: true,
    });
    return;
  }

  const guardianByResourceId = new Map(validAssignments.map((g) => [g.resourceId, g]));
  const lines = ['**📋 Your Resources:**', ''];
  for (const r of resources) {
    const userGuardian = guardianByResourceId.get(r.id);
    const isOwner = userGuardian?.role === 'OWNER';
    const roleBadge = isOwner ? '👑 Owner' : '🛡️ Guardian';
    lines.push(`• **${r.name}** (\`${r.id}\`) — ${roleBadge}`);
  }

  await interaction.reply({
    content: lines.join('\n'),
    ephemeral: true,
  });
}

/**
 * List all fields on a resource (names only, not values).
 */
async function handleFieldsList(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const userId = interaction.user.id;

  const { resources, resourceFields } = context.repositories;

  const canList = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'secret.metadata.read',
    undefined,
    interaction.id
  );
  if (!canList) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to list fields on this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  const fields = await resourceFields.findMetadataByResourceId(resourceId);

  if (fields.length === 0) {
    await interaction.reply({
      content: `📭 No fields found on resource **${resource.name}**.`,
      ephemeral: true,
    });
    return;
  }

  const lines = [
    `**📋 Fields on ${resource.name}:**`,
    '',
    ...fields.map((f) => `• \`${f.name}\``),
    '',
    '_Use `/resource fields get` to retrieve values._',
  ];

  await interaction.reply({
    content: lines.join('\n'),
    ephemeral: true,
  });
}

/**
 * Get a field value from a resource.
 * Owner/Guardian: Direct access via DM.
 * Non-Guardian: Would trigger approval (Phase 3 - for now, deny).
 */
async function handleFieldsGet(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const name = interaction.options.getString('name', true);
  const userId = interaction.user.id;

  const { resources, resourceFields } = context.repositories;

  const canReveal = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'secret.value.read',
    name,
    interaction.id
  );
  if (!canReveal) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    if (!canView) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    const resource = await resources.findMetadataById(resourceId);
    if (!resource) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    // Create approval request for field access (caller already has safe visibility)
    await createFieldAccessRequest(interaction, context, resource.name, resourceId, name, userId);
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check existence without decryption before running audited reveal
  const fieldMeta = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (!fieldMeta) {
    await interaction.reply({
      content: `❌ Field \`${name}\` not found on this resource.`,
      ephemeral: true,
    });
    return;
  }

  // Direct access allowed — execute policy-aware audited reveal before materializing plaintext
  const principal = createDiscordPrincipal(userId, interaction.id);
  const field = await context.services.resource.revealField(resourceId, name, principal);

  if (!field) {
    await interaction.reply({
      content: `❌ Field \`${name}\` not found on this resource.`,
      ephemeral: true,
    });
    return;
  }

  // Send value via DM
  try {
    const dm = await interaction.user.createDM();
    await dm.send(
      [
        `🔐 **Field value for ${resource.name}:**`,
        '',
        `**${field.name}:** \`${field.value}\``,
        '',
        '_Keep this value secure._',
      ].join('\n')
    );

    logger.info('Field value sent via DM', {
      resourceId,
      fieldName: name,
      userId,
    });

    await interaction.reply({
      content: '✅ Field value sent to your DMs.',
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to DM field value', { error });
    await interaction.reply({
      content: "⚠️ I couldn't send you a DM. Please enable DMs from this server and try again.",
      ephemeral: true,
    });
  }
}

/**
 * Remove a field from a resource.
 */
async function handleFieldsRemove(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const name = interaction.options.getString('name', true);
  const userId = interaction.user.id;

  const { resources, resourceFields } = context.repositories;

  const canDelete = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'secret.delete',
    name,
    interaction.id
  );
  if (!canDelete) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to remove fields from this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  const field = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (!field) {
    await interaction.reply({
      content: `❌ Field \`${name}\` not found on this resource.`,
      ephemeral: true,
    });
    return;
  }

  try {
    await context.services.resource.deleteField(
      resourceId,
      name,
      createDiscordPrincipal(userId, interaction.id)
    );

    logger.info('Resource field deleted', {
      fieldId: field.id,
      resourceId,
      name,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **Field removed successfully!**',
        '',
        `**Resource:** ${resource.name}`,
        `**Field:** \`${name}\``,
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to remove resource field', { error });
    await interaction.reply({
      content: '❌ Failed to remove field. Please try again.',
      ephemeral: true,
    });
  }
}

/**
 * Link a 2FA account to a resource.
 */
async function handleLink2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const accountId = interaction.options.getString('account', true);
  const consentId = interaction.options.getString('consent-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;
  const principal = createDiscordPrincipal(userId, interaction.id);

  const canLink = await hasCapability(context.repositories, principal, 'totp.link.manage', {
    resourceId,
    totpAccountId: accountId,
    totpLinkOperation: 'LINK',
  });
  if (!canLink.allowed) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to link a 2FA account to this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  try {
    await context.services.resource.linkTOTPAccount(resourceId, accountId, principal, consentId);

    logger.info('Linked 2FA account to resource', {
      resourceId,
      totpAccountId: accountId,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **2FA account linked successfully!**',
        '',
        `**Resource:** ${resource.name}`,
        `**2FA Account ID:** \`${accountId}\``,
        '',
        '_Use `/resource 2fa get` to retrieve codes._',
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to link 2FA account', { error });
    await interaction.reply({
      content: '❌ Failed to link 2FA account. It may already be linked to another resource.',
      ephemeral: true,
    });
  }
}

/**
 * Unlink 2FA account from a resource.
 */
async function handleUnlink2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;
  const principal = createDiscordPrincipal(userId, interaction.id);

  // Look up metadata internally so an external TOTP custody owner (without resource.view)
  // can still unlink their own account per KB §6.7, while outsiders get an opaque denial.
  const resource = await resources.findMetadataById(resourceId);
  const canUnlink = await hasCapability(context.repositories, principal, 'totp.link.manage', {
    resourceId,
    totpAccountId: resource?.totpAccountId ?? undefined,
    totpLinkOperation: 'UNLINK',
  });
  if (!canUnlink.allowed) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to unlink the 2FA account from this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  try {
    await context.services.resource.unlinkTOTPAccount(resourceId, principal);

    logger.info('Unlinked 2FA account from resource', {
      resourceId,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **2FA account unlinked successfully!**',
        '',
        `**Resource:** ${resource.name}`,
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to unlink 2FA account', { error });
    await interaction.reply({
      content: '❌ Failed to unlink 2FA account. Please try again.',
      ephemeral: true,
    });
  }
}

/**
 * Get the linked 2FA code for a resource.
 * Owner/Guardian: Direct access via DM.
 * Non-Guardian: Would trigger approval (Phase 3 - for now, deny).
 */
async function handleGet2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;

  const canReveal = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'totp.code.read',
    undefined,
    interaction.id
  );
  if (!canReveal) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    if (!canView) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    const resource = await resources.findMetadataById(resourceId);
    if (!resource) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    // Create approval request for 2FA access (caller already has safe visibility)
    await create2FAAccessRequest(interaction, context, resource.name, resourceId, userId);
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Rate limiting
  if (!rateLimiter.check(`${userId}:${resourceId}:get-2fa`)) {
    await interaction.reply({
      content: '❌ Rate limit exceeded. Please wait a few seconds before requesting another code.',
      ephemeral: true,
    });
    return;
  }

  const code = await context.services.resource.revealTOTPCode(
    resourceId,
    createDiscordPrincipal(userId, interaction.id)
  );

  // Send via DM
  try {
    const dm = await interaction.user.createDM();
    await dm.send(
      [
        `🔐 **2FA code for ${resource.name}:**`,
        '',
        `**${code}**`,
        '',
        '_Code is time-based and will expire soon._',
      ].join('\n')
    );

    logger.info('Sent linked 2FA code via DM', {
      resourceId,
      userId,
    });

    await interaction.reply({
      content: '✅ 2FA code sent to your DMs.',
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to DM 2FA code', { error });
    await interaction.reply({
      content: "⚠️ I couldn't send you a DM. Please enable DMs from this server and try again.",
      ephemeral: true,
    });
  }
}

/**
 * Create an approval request for field access and notify guardians.
 */
async function createFieldAccessRequest(
  interaction: ChatInputCommandInteraction,
  context: CommandContext,
  resourceName: string,
  resourceId: string,
  fieldName: string,
  requesterId: string
): Promise<void> {
  const { resourceFields } = context.repositories;
  const principal = createDiscordPrincipal(requesterId, interaction.id);

  // Enforce safe visibility before checking field existence
  const canView = await hasCapability(context.repositories, principal, 'resource.view', {
    resourceId,
  });
  if (!canView.allowed) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Validate field still exists without decrypting before creating approval request
  const existingField = await resourceFields.findMetadataByResourceAndName(resourceId, fieldName);
  if (!existingField) {
    await interaction.reply({
      content: `❌ Field \`${fieldName}\` no longer exists on this resource.`,
      ephemeral: true,
    });
    return;
  }

  // Create the approval request via DomainPorts (which enqueues outbox events atomically)
  const result = await context.services.ports.createApprovalRequest(
    principal,
    resourceId,
    'secret.value.read',
    fieldName,
    {
      reason: `Requesting access to field "${fieldName}" on ${resourceName}`,
      constraints: { fieldName },
      expiresInMs: 15 * 60 * 1000, // 15 minutes
    },
    interaction.id
  );

  if (!result.success || !result.request) {
    logger.warn('Failed to create field access request via DomainPorts', {
      resourceId,
      fieldName,
      requesterId,
      error: result.error,
    });
    await interaction.reply({
      content: '❌ Failed to create access request.',
      ephemeral: true,
    });
    return;
  }

  logger.info('Created field access request', {
    requestId: result.request.id,
    resourceId,
    fieldName,
    requesterId,
  });

  await interaction.reply({
    content: [
      '🔔 **Access request sent!**',
      '',
      `Your request for field **${fieldName}** on **${resourceName}** has been submitted.`,
      '',
      `Request ID: \`${result.request.id}\``,
      '_Guardians will be notified for approval._',
      '_Request expires in 15 minutes._',
    ].join('\n'),
    ephemeral: true,
  });
}

/**
 * Create an approval request for 2FA code access and notify guardians.
 */
async function create2FAAccessRequest(
  interaction: ChatInputCommandInteraction,
  context: CommandContext,
  resourceName: string,
  resourceId: string,
  requesterId: string
): Promise<void> {
  const { resource: resourceService } = context.services;
  const principal = createDiscordPrincipal(requesterId, interaction.id);

  // Enforce safe visibility before checking TOTP link state
  const canView = await hasCapability(context.repositories, principal, 'resource.view', {
    resourceId,
  });
  if (!canView.allowed) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Validate TOTP account still linked before creating approval request (prevent race condition)
  if (!(await resourceService.hasLinkedTOTP(resourceId))) {
    await interaction.reply({
      content: '❌ No 2FA account is linked to this resource anymore.',
      ephemeral: true,
    });
    return;
  }

  // Create the approval request via DomainPorts (which enqueues outbox events atomically)
  const result = await context.services.ports.createApprovalRequest(
    principal,
    resourceId,
    'totp.code.read',
    null,
    {
      reason: `Requesting access to linked 2FA code on ${resourceName}`,
      expiresInMs: 5 * 60 * 1000, // 5 minutes (shorter for TOTP)
    },
    interaction.id
  );

  if (!result.success || !result.request) {
    logger.warn('Failed to create 2FA access request via DomainPorts', {
      resourceId,
      requesterId,
      error: result.error,
    });
    await interaction.reply({
      content: '❌ Failed to create access request.',
      ephemeral: true,
    });
    return;
  }

  logger.info('Created 2FA access request', {
    requestId: result.request.id,
    resourceId,
    requesterId,
  });

  await interaction.reply({
    content: [
      '🔔 **Access request sent!**',
      '',
      `Your request for 2FA code on **${resourceName}** has been submitted.`,
      '',
      `Request ID: \`${result.request.id}\``,
      '_Guardians will be notified for approval._',
      '_Request expires in 5 minutes (TOTP codes are time-sensitive)._',
    ].join('\n'),
    ephemeral: true,
  });
}
