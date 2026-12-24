/**
 * Handler for /access request command.
 *
 * Allows authorized users to request typed, scoped access to a protected resource.
 */

import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from './context.js';
import { logger } from '../../logging/logger.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { hasCapability } from '../../domain/policy.js';
import {
  discordTimestamp,
  embedReply,
  errorEmbed,
  formatActionLabel,
  infoEmbed,
  inlineCode,
} from '../ui/format.js';

const OPAQUE_REQUEST_ERROR = 'Unable to submit access request for this target.';
const ALLOWED_REQUEST_ACTIONS = new Set(['secret.value.read', 'totp.code.read']);
const MAX_REQUEST_REASON_LENGTH = 500;

/**
 * Handle the /access request command.
 *
 * Creates a typed, scoped approval request for the specified resource target.
 */
export async function handleRequestAccess(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  try {
    const resourceId = interaction.options.getString('resource-id', true);
    const action = interaction.options.getString('action', true);
    const fieldNameRaw = interaction.options.getString('field-name');
    const reasonInput = interaction.options.getString('reason');
    const fieldName = fieldNameRaw?.trim() || null;
    const userId = interaction.user.id;
    const { services, repositories } = context;

    if (!ALLOWED_REQUEST_ACTIONS.has(action)) {
      await interaction.reply(
        embedReply(errorEmbed('❌ Request Failed', OPAQUE_REQUEST_ERROR), { ephemeral: true })
      );
      return;
    }

    const principal = createDiscordPrincipal(userId, interaction.id);

    // Enforce safe visibility BEFORE checking existence or revealing resource metadata
    const visibility = await hasCapability(repositories, principal, 'resource.view', {
      resourceId,
    });
    if (!visibility.allowed) {
      const secretMeta = await hasCapability(repositories, principal, 'secret.metadata.read', {
        resourceId,
      });
      const totpMeta = await hasCapability(repositories, principal, 'totp.metadata.read', {
        resourceId,
      });
      if (!secretMeta.allowed && !totpMeta.allowed) {
        await interaction.reply(
          embedReply(errorEmbed('❌ Request Failed', OPAQUE_REQUEST_ERROR), { ephemeral: true })
        );
        return;
      }
    }

    if (action === 'secret.value.read' && !fieldName) {
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Missing Field Name',
            `Please specify ${inlineCode('field-name')} when requesting access to a secret field.`
          ),
          { ephemeral: true }
        )
      );
      return;
    }

    if (action === 'totp.code.read' && fieldName) {
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Unexpected Field Name',
            `Do not specify ${inlineCode('field-name')} when requesting a linked 2FA code.`
          ),
          { ephemeral: true }
        )
      );
      return;
    }

    // Lookup metadata only after visibility is verified
    const resource = await repositories.resources.findMetadataById(resourceId);
    if (!resource) {
      await interaction.reply(
        embedReply(errorEmbed('❌ Request Failed', OPAQUE_REQUEST_ERROR), { ephemeral: true })
      );
      return;
    }

    const targetKey = action === 'secret.value.read' ? fieldName : null;
    const trimmedReason = reasonInput?.trim();
    const reason =
      trimmedReason && trimmedReason.length > 0
        ? trimmedReason.slice(0, MAX_REQUEST_REASON_LENGTH)
        : `Requested ${action} via Discord command by <@${userId}>`;

    // Create new approval request via DomainPorts (which enqueues outbox events atomically)
    const result = await services.ports.createApprovalRequest(
      principal,
      resourceId,
      action,
      targetKey,
      {
        reason,
      },
      interaction.id
    );

    if (!result.success || !result.request) {
      logger.error('Failed to create approval request', { error: result.error });
      await interaction.reply(
        embedReply(errorEmbed('❌ Request Failed', OPAQUE_REQUEST_ERROR), { ephemeral: true })
      );
      return;
    }

    logger.info('Approval request created via Discord command', {
      requestId: result.request.id,
      resourceId,
      action,
      userId,
    });

    const fields = [
      { name: 'Resource', value: `**${resource.name}**`, inline: true },
      { name: 'Action', value: formatActionLabel(action), inline: true },
      {
        name: 'Target',
        value: targetKey ? inlineCode(targetKey) : 'Linked 2FA code',
        inline: true,
      },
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
    ];

    await interaction.reply(
      embedReply(
        infoEmbed('📝 Access Request Submitted', undefined, {
          fields,
          footer: 'Guardians have been notified via DM',
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Error handling requestAccess command', { error });
    try {
      const payload = embedReply(
        errorEmbed('❌ Request Failed', 'An unexpected error occurred while requesting access.'),
        { ephemeral: true }
      );
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload);
      } else {
        await interaction.reply(payload);
      }
    } catch (replyError) {
      logger.error('Failed to send error reply in requestAccess command', { error: replyError });
    }
  }
}
