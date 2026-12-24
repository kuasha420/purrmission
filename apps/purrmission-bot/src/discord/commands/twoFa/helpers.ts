import type { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { logger } from '../../../logging/logger.js';
import { embedReply, inlineCode, successEmbed, warningEmbed } from '../../ui/format.js';

/**
 * Send a DM embed to the user. If DM fails, log error and send ephemeral warning embed
 * pointing to `/check-dm-connectivity`.
 */
export async function sendDmEmbedOrFallback(
  interaction: ChatInputCommandInteraction,
  dmEmbed: EmbedBuilder,
  successDescription: string,
  logErrorContext: string
): Promise<void> {
  try {
    const dm = await interaction.user.createDM();
    await dm.send({ embeds: [dmEmbed] });
    await interaction.reply(
      embedReply(successEmbed('📬 Sent to your DMs', successDescription), { ephemeral: true })
    );
  } catch (error) {
    logger.error(logErrorContext, error);
    await interaction.reply(
      embedReply(
        warningEmbed(
          '⚠️ Could Not Send DM',
          `I couldn't send you a DM (DMs may be disabled). Please enable DMs from this server or run ${inlineCode('/check-dm-connectivity')} to troubleshoot.`
        ),
        { ephemeral: true }
      )
    );
  }
}

/**
 * Send a DM to the user with message lines.
 * If DM fails, log error and send ephemeral fallback message.
 */
export async function sendDmOrFallback(
  interaction: ChatInputCommandInteraction,
  messageLines: string[],
  successMessage: string,
  logErrorContext: string
): Promise<void> {
  try {
    const dm = await interaction.user.createDM();
    await dm.send(messageLines.join('\n'));
    await interaction.reply({
      content: successMessage,
      ephemeral: true,
    });
  } catch (error) {
    logger.error(logErrorContext, error);
    await interaction.reply(
      embedReply(
        warningEmbed(
          '⚠️ Could Not Send DM',
          `I couldn't send you a DM (DMs may be disabled). Please enable DMs from this server or run ${inlineCode('/check-dm-connectivity')} to troubleshoot.`
        ),
        { ephemeral: true }
      )
    );
  }
}
