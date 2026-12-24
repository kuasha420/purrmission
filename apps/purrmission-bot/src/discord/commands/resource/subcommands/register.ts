import { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { MAX_RESOURCE_NAME_LENGTH } from '../helpers.js';

export async function handleRegisterResource(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const name = interaction.options.getString('name', true).trim();
  const userId = interaction.user.id;

  if (name.length === 0 || name.length > MAX_RESOURCE_NAME_LENGTH) {
    await interaction.reply({
      content: `❌ Resource name must be between 1 and ${MAX_RESOURCE_NAME_LENGTH} characters.`,
      ephemeral: true,
    });
    return;
  }

  logger.info('Registering new resource', {
    name,
    ownerId: userId,
    guildId: interaction.guildId,
  });

  try {
    const principal = createDiscordPrincipal(userId, interaction.id);
    const { resource, guardian, plaintextApiKey } = await context.services.resource.createResource(
      name,
      principal
    );

    await interaction.reply({
      content: [
        '✅ **Resource registered successfully!**',
        '',
        `**Name:** ${resource.name}`,
        `**ID:** \`${resource.id}\``,
        `**Mode:** ${resource.mode}`,
        '',
        '⚠️ **API Key (save this - it will only be shown once):**',
        `\`\`\`${plaintextApiKey}\`\`\``,
        '',
        `You have been added as the **OWNER** (Guardian ID: \`${guardian.id}\`).`,
        '',
        'Use `/guardian add` to add more guardians.',
      ].join('\n'),
      ephemeral: true,
    });

    logger.info('Resource registered', { resourceId: resource.id, ownerId: userId });
  } catch (error) {
    logger.error('Failed to register resource', error);

    await interaction.reply({
      content: '❌ Failed to register resource. Please try again.',
      ephemeral: true,
    });
  }
}
