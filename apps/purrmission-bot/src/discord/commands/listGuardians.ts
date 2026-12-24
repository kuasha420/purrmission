/**
 * Handler for /guardian list command.
 */

import type { ChatInputCommandInteraction } from 'discord.js';
import type { Services } from '../../domain/services.js';
import { logger } from '../../logging/logger.js';
import { embedReply, errorEmbed, formatRoleBadge, infoEmbed, inlineCode } from '../ui/format.js';

export async function handleListGuardians(
  interaction: ChatInputCommandInteraction,
  services: Services
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const callerId = interaction.user.id;

  try {
    const result = await services.resource.listGuardians(resourceId, callerId);

    if (!result.success) {
      await interaction.reply(
        embedReply(
          errorEmbed('❌ Failed to List Guardians', result.error || 'Failed to list guardians'),
          { ephemeral: true }
        )
      );
      return;
    }

    const guardians = result.guardians;

    if (!guardians || guardians.length === 0) {
      await interaction.reply(
        embedReply(
          infoEmbed('🛡️ Guardians', `No guardians found for resource ${inlineCode(resourceId)}.`, {
            footer: `Use /guardian add to add a guardian`,
          }),
          { ephemeral: true }
        )
      );
      return;
    }

    const guardianList = guardians
      .map((g) => `• <@${g.discordUserId}> — ${formatRoleBadge(g.role)}`)
      .join('\n');

    await interaction.reply(
      embedReply(
        infoEmbed('🛡️ Resource Guardians', guardianList, {
          fields: [{ name: 'Resource ID', value: inlineCode(resourceId), inline: true }],
          footer: `${guardians.length} guardian${guardians.length === 1 ? '' : 's'}`,
        }),
        { ephemeral: true, allowedMentions: { users: [] } }
      )
    );
  } catch (error) {
    logger.error('Failed to list guardians', {
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });

    await interaction.reply(
      embedReply(
        errorEmbed('❌ Failed to List Guardians', 'Failed to list guardians. Please try again.'),
        { ephemeral: true }
      )
    );
  }
}
