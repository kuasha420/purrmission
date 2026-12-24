import type { ChatInputCommandInteraction } from 'discord.js';
import type { Services } from '../../domain/services.js';
import { logger } from '../../logging/logger.js';
import type { ApprovalDecision, ApprovalRequest } from '../../domain/models.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import {
  embedReply,
  errorEmbed,
  formatStatusBadge,
  inlineCode,
  successEmbed,
  warningEmbed,
} from '../ui/format.js';
import { buildResolvedApprovalUpdate } from '../ui/approvalCard.js';

/**
 * Handle approval/denial decision commands.
 * Shared logic for /approve and /deny to avoid duplication.
 */
export async function handleDecisionCommand(
  interaction: ChatInputCommandInteraction,
  services: Services,
  decision: ApprovalDecision
): Promise<void> {
  const requestId = interaction.options.getString('request-id', true);
  const userId = interaction.user.id;
  const isApprove = decision === 'APPROVE';

  try {
    const principal = createDiscordPrincipal(userId, interaction.id);

    const result = await services.ports.recordApprovalDecision(
      principal,
      requestId,
      decision,
      undefined,
      interaction.id
    );

    if (result.success) {
      const embed = isApprove
        ? successEmbed('✅ Request Approved', undefined, {
            fields: [
              { name: 'Status', value: formatStatusBadge('APPROVED'), inline: true },
              { name: 'Request ID', value: inlineCode(requestId), inline: true },
            ],
            timestamp: true,
          })
        : warningEmbed('🚫 Request Denied', undefined, {
            fields: [
              { name: 'Status', value: formatStatusBadge('DENIED'), inline: true },
              { name: 'Request ID', value: inlineCode(requestId), inline: true },
            ],
            timestamp: true,
          });

      await interaction.reply(embedReply(embed, { ephemeral: true }));

      // Update original message
      const request = await services.ports.getApprovalRequest(principal, requestId, interaction.id);
      if (request) {
        await updateDiscordMessage(interaction, request, decision, userId);
      }
    } else {
      logger.warn(`Failed to ${decision.toLowerCase()} request via DomainPorts`, {
        requestId,
        decision,
        userId,
        error: result.error,
      });
      await interaction.reply(
        embedReply(
          errorEmbed(
            `❌ Failed to ${isApprove ? 'Approve' : 'Deny'} Request`,
            `Failed to ${decision.toLowerCase()} request.`
          ),
          { ephemeral: true }
        )
      );
    }
  } catch (error) {
    logger.error(`Error executing ${decision.toLowerCase()} command`, {
      err: error,
      requestId,
      userId,
    });

    const replyOptions = embedReply(
      errorEmbed(
        '❌ Decision Failed',
        `An unexpected error occurred while processing your ${decision.toLowerCase()}.`
      ),
      { ephemeral: true }
    );

    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(replyOptions);
      } else {
        await interaction.reply(replyOptions);
      }
    } catch (replyError) {
      logger.error('Failed to send error response', { err: replyError });
    }
  }
}

/**
 * Updates the original Discord request message with the decision using the shared approval card builder.
 */
async function updateDiscordMessage(
  interaction: ChatInputCommandInteraction,
  request: ApprovalRequest,
  decision: ApprovalDecision,
  userId: string
): Promise<void> {
  if (!request.discordChannelId || !request.discordMessageId) {
    return;
  }

  try {
    const channel = await interaction.client.channels.fetch(request.discordChannelId);
    if (!channel?.isTextBased()) {
      logger.warn('Could not find a text-based channel to update the message.', {
        channelId: request.discordChannelId,
        requestId: request.id,
      });
      return;
    }

    const message = await channel.messages.fetch(request.discordMessageId);
    const updatePayload = buildResolvedApprovalUpdate(
      message.embeds[0],
      decision,
      userId,
      request.id
    );

    await message.edit(updatePayload);
  } catch (err) {
    logger.error('Failed to update original discord message', { err, requestId: request.id });
  }
}
