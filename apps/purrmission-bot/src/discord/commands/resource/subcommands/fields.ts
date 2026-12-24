import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { hasCapability } from '../../../../domain/policy.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { OPAQUE_RESOURCE_DENIAL, hasResourceCapability } from '../helpers.js';

export async function handleFieldsAdd(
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

export async function handleFieldsList(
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

export async function handleFieldsGet(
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

export async function handleFieldsRemove(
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
