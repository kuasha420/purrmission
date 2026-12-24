/**
 * Handler for approval button interactions.
 *
 * Processes approve/deny button clicks for approval requests.
 */

import { type ButtonInteraction, type Client } from 'discord.js';
import type { Services } from '../../domain/services.js';
import type { ApprovalDecision } from '../../domain/models.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import type { Repositories } from '../../domain/repositories.js';
import { logger } from '../../logging/logger.js';
import { embedReply, errorEmbed } from '../ui/format.js';
import { buildResolvedApprovalUpdate, createApprovalEmbed } from '../ui/approvalCard.js';

export { createApprovalEmbed };

/**
 * Parse the custom ID to extract action and request ID.
 *
 * Format: purrmission:<action>:<requestId>
 */
function parseCustomId(customId: string): { action: ApprovalDecision; requestId: string } | null {
  const parts = customId.split(':');
  if (parts.length !== 3 || parts[0] !== 'purrmission') {
    return null;
  }

  const [, actionStr, requestId] = parts;
  const action = actionStr.toUpperCase() as ApprovalDecision;

  if (action !== 'APPROVE' && action !== 'DENY') {
    return null;
  }

  return { action, requestId };
}

/**
 * Handle approval button interactions.
 *
 * @param interaction - The button interaction
 * @param services - Application services
 * @param repositories - Repositories for data access
 * @param discordClient - Discord client for sending DMs
 */
export async function handleApprovalButton(
  interaction: ButtonInteraction,
  services: Services,
  _repositories: Repositories,
  _discordClient: Client
): Promise<void> {
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) {
    logger.warn('Invalid button customId', { customId: interaction.customId });
    await interaction.reply(
      embedReply(errorEmbed('❌ Invalid Button Action', 'This button action is not recognized.'), {
        ephemeral: true,
      })
    );
    return;
  }

  const { action, requestId } = parsed;
  const userId = interaction.user.id;

  logger.info('Processing approval button', {
    action,
    requestId,
    userId,
  });

  // Defer the reply while we process
  await interaction.deferUpdate();

  try {
    const principal = createDiscordPrincipal(userId, interaction.id);

    // Record the decision via the ports layer
    const result = await services.ports.recordApprovalDecision(
      principal,
      requestId,
      action,
      undefined,
      interaction.id
    );

    if (!result.success) {
      logger.warn('Failed to record approval button decision via DomainPorts', {
        requestId,
        action,
        userId,
        error: result.error,
      });
      await interaction.followUp(
        embedReply(errorEmbed('❌ Decision Failed', 'Request decision recording failed.'), {
          ephemeral: true,
        })
      );
      return;
    }

    const request = await services.ports.getApprovalRequest(principal, requestId, interaction.id);
    if (!request) {
      await interaction.followUp(
        embedReply(
          errorEmbed('❌ Request Unavailable', 'Could not retrieve approval request details.'),
          { ephemeral: true }
        )
      );
      return;
    }

    // Update the original message to show the decision using the shared approval card builder
    const updatePayload = buildResolvedApprovalUpdate(
      interaction.message.embeds[0],
      action,
      userId,
      requestId
    );

    await interaction.editReply(updatePayload);

    // Approval records a decision and may mint an immutable grant. It is never reveal authority.
    // Requester redemption must occur through a separate authenticated, grant-consuming POST use
    // case (#122/#128); until that exists, the Discord decision path deliberately fails closed.
    logger.info('Approval button processed', { requestId, action, userId });
  } catch (error) {
    logger.error('Failed to process approval button', { requestId, error });

    await interaction.followUp(
      embedReply(
        errorEmbed('❌ Decision Failed', 'Failed to process your decision. Please try again.'),
        { ephemeral: true }
      )
    );
  }
}
