/**
 * Handler for /auth command.
 *
 * Authentication commands (CLI login approval).
 */

import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';

import type { CommandContext } from './context.js';
import { logger } from '../../logging/logger.js';
import { embedReply, errorEmbed, inlineCode, successEmbed } from '../ui/format.js';

export const authCommand = new SlashCommandBuilder()
  .setName('auth')
  .setDescription('Authentication commands')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('login')
      .setDescription('Approve a Pawthy CLI login request')
      .addStringOption((option) =>
        option
          .setName('code')
          .setDescription('The 19-character code from the CLI (e.g., ABCD-1234-EF56-7890)')
          .setRequired(true)
          .setMinLength(19)
          .setMaxLength(19)
      )
  );

/**
 * Handle /auth subcommands.
 */
export async function handleAuthCommand(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === 'login') {
    await handleAuthLogin(interaction, context);
    return;
  }

  await interaction.reply(
    embedReply(
      errorEmbed('❌ Unknown Subcommand', `Unknown subcommand: ${inlineCode(subcommand)}`),
      { ephemeral: true }
    )
  );
}

/**
 * Handle the /auth login subcommand.
 */
export async function handleAuthLogin(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const code = interaction.options.getString('code', true).toUpperCase().trim();
  const userId = interaction.user.id;

  try {
    const success = await context.services.auth.approveSession(code, userId);

    if (success) {
      await interaction.reply(
        embedReply(
          successEmbed(
            '✅ CLI Session Approved',
            'Return to your terminal — Pawthy CLI will finish signing in automatically.',
            {
              fields: [{ name: 'Linked Account', value: `<@${userId}>`, inline: true }],
              timestamp: true,
            }
          ),
          { ephemeral: true }
        )
      );

      logger.info('Approved CLI session', {
        userId,
        userCode: code,
      });
    } else {
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Login Approval Failed',
            `The code may be invalid, expired, or already used. Re-run ${inlineCode('pawthy login')} to get a fresh code.`
          ),
          { ephemeral: true }
        )
      );
    }
  } catch (error: unknown) {
    if (error instanceof Error) {
      logger.error('Error handling auth login', {
        message: error.message,
        stack: error.stack,
      });
    } else {
      logger.error('Error handling auth login', { error: String(error) });
    }
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Login Error', 'An internal error occurred while processing your login.'),
        { ephemeral: true }
      )
    );
  }
}
