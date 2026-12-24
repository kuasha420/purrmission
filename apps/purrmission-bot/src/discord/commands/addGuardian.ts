import type { ChatInputCommandInteraction } from 'discord.js';
import type { Services } from '../../domain/services.js';
import { logger } from '../../logging/logger.js';
import { embedReply, errorEmbed, formatRoleBadge, inlineCode, successEmbed } from '../ui/format.js';

/**
 * Handle the /guardian add command.
 *
 * @param interaction - The command interaction
 * @param services - Application services
 */
export async function handleAddGuardian(
  interaction: ChatInputCommandInteraction,
  services: Services
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const targetUser = interaction.options.getUser('user', true);
  const callerId = interaction.user.id;

  logger.info('Adding guardian to resource', {
    resourceId,
    targetUserId: targetUser.id,
    callerId,
  });

  try {
    const result = await services.resource.addGuardian(resourceId, targetUser.id, callerId);

    if (!result.success || !result.guardian) {
      await interaction.reply(
        embedReply(
          errorEmbed('❌ Failed to Add Guardian', result.error ?? 'Failed to add guardian'),
          { ephemeral: true }
        )
      );
      return;
    }

    const guardian = result.guardian;

    await interaction.reply(
      embedReply(
        successEmbed('✅ Guardian Added', undefined, {
          fields: [
            { name: 'User', value: `<@${targetUser.id}>`, inline: true },
            { name: 'Role', value: formatRoleBadge(guardian.role), inline: true },
            { name: 'Resource ID', value: inlineCode(resourceId), inline: false },
            { name: 'Guardian ID', value: inlineCode(guardian.id), inline: false },
          ],
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );

    logger.info('Guardian added successfully', {
      resourceId,
      guardianId: guardian.id,
      targetUserId: targetUser.id,
    });
  } catch (error) {
    logger.error('Failed to add guardian', {
      resourceId,
      targetUserId: targetUser.id,
      error: error instanceof Error ? error.message : String(error),
    });

    await interaction.reply(
      embedReply(
        errorEmbed('❌ Failed to Add Guardian', 'Failed to add guardian. Please try again.'),
        {
          ephemeral: true,
        }
      )
    );
  }
}
