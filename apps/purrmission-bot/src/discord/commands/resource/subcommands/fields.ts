import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { hasCapability } from '../../../../domain/policy.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { OPAQUE_RESOURCE_DENIAL, hasResourceCapability } from '../helpers.js';
import {
  DISCORD_LIMITS,
  discordTimestamp,
  embedReply,
  errorEmbed,
  infoEmbed,
  inlineCode,
  secretEmbed,
  spoilerCode,
  successEmbed,
  warningEmbed,
} from '../../../ui/format.js';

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
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Invalid Field Name',
          'Use 1–64 characters: letters, numbers, hyphens, and underscores only.'
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  // Validate field value length (max 10KB to prevent abuse)
  const MAX_VALUE_LENGTH = 10 * 1024; // 10KB
  if (value.length > MAX_VALUE_LENGTH) {
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Field Value Too Long', `Maximum length is ${MAX_VALUE_LENGTH} characters.`),
        { ephemeral: true }
      )
    );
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
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Access Denied',
          canView
            ? 'You do not have permission to add fields to this resource.'
            : OPAQUE_RESOURCE_DENIAL
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply(
      embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
    );
    return;
  }

  // Check if field already exists without decrypting secret values
  const existing = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (existing) {
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Field Already Exists',
          `A field named ${inlineCode(name)} already exists on this resource.`
        ),
        { ephemeral: true }
      )
    );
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

    await interaction.reply(
      embedReply(
        successEmbed('✅ Secret Field Saved', undefined, {
          fields: [
            { name: 'Resource', value: `**${resource.name}**`, inline: true },
            { name: 'Field', value: inlineCode(field.name), inline: true },
          ],
          footer: 'Encrypted at rest (AES-256-GCM)',
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Failed to add resource field', { error });
    await interaction.reply(
      embedReply(errorEmbed('❌ Save Failed', 'Failed to add field. Please try again.'), {
        ephemeral: true,
      })
    );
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
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Access Denied',
          canView
            ? 'You do not have permission to list fields on this resource.'
            : OPAQUE_RESOURCE_DENIAL
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply(
      embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
    );
    return;
  }

  const fields = await resourceFields.findMetadataByResourceId(resourceId);

  if (fields.length === 0) {
    await interaction.reply(
      embedReply(
        infoEmbed(
          `📋 Secret Fields — ${resource.name}`,
          `📭 No fields found on resource **${resource.name}**.`,
          { footer: 'Use /resource fields add to store an encrypted field' }
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  const description = fields.map((f) => `• ${inlineCode(f.name)}`).join('\n');

  await interaction.reply(
    embedReply(
      infoEmbed(`📋 Secret Fields — ${resource.name}`, description, {
        footer: `${fields.length} field${fields.length === 1 ? '' : 's'} • Use /resource fields get to reveal a value`,
      }),
      { ephemeral: true }
    )
  );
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
      await interaction.reply(
        embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
      );
      return;
    }

    const resource = await resources.findMetadataById(resourceId);
    if (!resource) {
      await interaction.reply(
        embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
      );
      return;
    }

    // Create approval request for field access (caller already has safe visibility)
    await createFieldAccessRequest(interaction, context, resource.name, resourceId, name, userId);
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply(
      embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
    );
    return;
  }

  // Check existence without decryption before running audited reveal
  const fieldMeta = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (!fieldMeta) {
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Field Not Found', `Field ${inlineCode(name)} not found on this resource.`),
        { ephemeral: true }
      )
    );
    return;
  }

  // Direct access allowed — execute policy-aware audited reveal before materializing plaintext
  const principal = createDiscordPrincipal(userId, interaction.id);
  const field = await context.services.resource.revealField(resourceId, name, principal);

  if (!field) {
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Field Not Found', `Field ${inlineCode(name)} not found on this resource.`),
        { ephemeral: true }
      )
    );
    return;
  }

  // Send value via DM
  try {
    const dm = await interaction.user.createDM();
    const formattedValue = spoilerCode(field.value);

    if (formattedValue.length <= DISCORD_LIMITS.EMBED_FIELD_VALUE) {
      await dm.send({
        embeds: [
          secretEmbed(`🔐 Secret Field — ${resource.name}`, undefined, {
            fields: [
              { name: 'Field', value: inlineCode(field.name), inline: false },
              { name: 'Value', value: formattedValue, inline: false },
            ],
            timestamp: true,
          }),
        ],
      });
    } else if (formattedValue.length <= DISCORD_LIMITS.EMBED_DESCRIPTION) {
      await dm.send({
        embeds: [
          secretEmbed(`🔐 Secret Field — ${resource.name}`, formattedValue, {
            fields: [{ name: 'Field', value: inlineCode(field.name), inline: false }],
            timestamp: true,
          }),
        ],
      });
    } else {
      // Very large secret (>4KB): send header embed + un-truncated spoilered chunks via DM
      await dm.send({
        embeds: [
          secretEmbed(
            `🔐 Secret Field — ${resource.name}`,
            `Value exceeds a single Discord embed (${field.value.length} chars) — delivered below in full.`,
            {
              fields: [{ name: 'Field', value: inlineCode(field.name), inline: false }],
              timestamp: true,
            }
          ),
        ],
      });
      const chunkSize = 1900;
      for (let offset = 0; offset < field.value.length; offset += chunkSize) {
        const chunk = field.value.slice(offset, offset + chunkSize);
        await dm.send({ content: spoilerCode(chunk) });
      }
    }

    logger.info('Field value sent via DM', {
      resourceId,
      fieldName: name,
      userId,
    });

    await interaction.reply(
      embedReply(
        successEmbed(
          '📬 Sent to your DMs',
          `Field ${inlineCode(field.name)} has been sent via DM.`
        ),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Failed to DM field value', { error });
    await interaction.reply(
      embedReply(
        warningEmbed(
          '⚠️ Could Not Send DM',
          `I couldn't send you a DM. Please enable DMs from this server or run ${inlineCode('/check-dm-connectivity')} to troubleshoot.`
        ),
        { ephemeral: true }
      )
    );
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
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Access Denied',
          canView
            ? 'You do not have permission to remove fields from this resource.'
            : OPAQUE_RESOURCE_DENIAL
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply(
      embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
    );
    return;
  }

  const field = await resourceFields.findMetadataByResourceAndName(resourceId, name);
  if (!field) {
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Field Not Found', `Field ${inlineCode(name)} not found on this resource.`),
        { ephemeral: true }
      )
    );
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

    await interaction.reply(
      embedReply(
        successEmbed('🗑️ Secret Field Removed', undefined, {
          fields: [
            { name: 'Resource', value: `**${resource.name}**`, inline: true },
            { name: 'Field', value: inlineCode(name), inline: true },
          ],
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Failed to remove resource field', { error });
    await interaction.reply(
      embedReply(errorEmbed('❌ Remove Failed', 'Failed to remove field. Please try again.'), {
        ephemeral: true,
      })
    );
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
    await interaction.reply(
      embedReply(errorEmbed('❌ Access Denied', OPAQUE_RESOURCE_DENIAL), { ephemeral: true })
    );
    return;
  }

  // Validate field still exists without decrypting before creating approval request
  const existingField = await resourceFields.findMetadataByResourceAndName(resourceId, fieldName);
  if (!existingField) {
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Field Not Found',
          `Field ${inlineCode(fieldName)} no longer exists on this resource.`
        ),
        { ephemeral: true }
      )
    );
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
    await interaction.reply(
      embedReply(errorEmbed('❌ Request Failed', 'Failed to create access request.'), {
        ephemeral: true,
      })
    );
    return;
  }

  logger.info('Created field access request', {
    requestId: result.request.id,
    resourceId,
    fieldName,
    requesterId,
  });

  await interaction.reply(
    embedReply(
      infoEmbed('🔔 Access Request Submitted', undefined, {
        fields: [
          { name: 'Resource', value: `**${resourceName}**`, inline: true },
          { name: 'Field', value: inlineCode(fieldName), inline: true },
          { name: 'Request ID', value: inlineCode(result.request.id), inline: false },
          ...(result.request.expiresAt
            ? [
                {
                  name: 'Expires',
                  value: discordTimestamp(result.request.expiresAt, 'R'),
                  inline: true,
                },
              ]
            : []),
        ],
        footer: 'Guardians will be notified via DM for approval',
        timestamp: true,
      }),
      { ephemeral: true }
    )
  );
}
