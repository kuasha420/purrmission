/**
 * Handler for /guardian remove command.
 */

import type { ChatInputCommandInteraction } from 'discord.js';
import type { Services } from '../../domain/services.js';
import { logger } from '../../logging/logger.js';
import { embedReply, errorEmbed, inlineCode, successEmbed } from '../ui/format.js';

export async function handleRemoveGuardian(
  interaction: ChatInputCommandInteraction,
  services: Services
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const targetUser = interaction.options.getUser('user', true);
  const callerId = interaction.user.id;

  logger.info('Removing guardian from resource', {
    resourceId,
    targetUserId: targetUser.id,
    callerId,
  });

  try {
    const result = await services.resource.removeGuardian(resourceId, callerId, targetUser.id);

    if (!result.success) {
      await interaction.reply(
        embedReply(
          errorEmbed('❌ Failed to Remove Guardian', result.error ?? 'Failed to remove guardian'),
          { ephemeral: true }
        )
      );
      return;
    }

    await interaction.reply(
      embedReply(
        successEmbed('✅ Guardian Removed', undefined, {
          fields: [
            { name: 'User', value: `${targetUser.tag} (<@${targetUser.id}>)`, inline: true },
            { name: 'Resource ID', value: inlineCode(resourceId), inline: true },
          ],
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Failed to remove guardian', {
      resourceId,
      targetUserId: targetUser.id,
      error: error instanceof Error ? error.message : String(error),
    });

    await interaction.reply(
      embedReply(
        errorEmbed('❌ Failed to Remove Guardian', 'Failed to remove guardian. Please try again.'),
        { ephemeral: true }
      )
    );
  }
}
