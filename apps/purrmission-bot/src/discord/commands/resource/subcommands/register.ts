import { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { MAX_RESOURCE_NAME_LENGTH } from '../helpers.js';
import {
  DISCORD_LIMITS,
  embedReply,
  errorEmbed,
  formatRoleBadge,
  inlineCode,
  spoilerBlock,
  successEmbed,
} from '../../../ui/format.js';

export async function handleRegisterResource(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const name = interaction.options.getString('name', true).trim();
  const userId = interaction.user.id;

  if (name.length === 0 || name.length > MAX_RESOURCE_NAME_LENGTH) {
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Invalid Resource Name',
          `Resource name must be between 1 and ${MAX_RESOURCE_NAME_LENGTH} characters.`
        ),
        { ephemeral: true }
      )
    );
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

    const apiKeySpoiler = spoilerBlock(plaintextApiKey, 'text');
    const apiKeyFitsField = apiKeySpoiler.length <= DISCORD_LIMITS.EMBED_FIELD_VALUE;

    await interaction.reply(
      embedReply(
        successEmbed(
          '✅ Resource Registered',
          apiKeyFitsField
            ? undefined
            : `⚠️ **One-Time API Key (save now — shown once):**\n${apiKeySpoiler}`,
          {
            fields: [
              { name: 'Name', value: `**${resource.name}**`, inline: true },
              { name: 'Resource ID', value: inlineCode(resource.id), inline: true },
              { name: 'Mode', value: inlineCode(resource.mode), inline: true },
              {
                name: 'Your Role',
                value: `${formatRoleBadge('OWNER')} (${inlineCode(guardian.id)})`,
                inline: false,
              },
              ...(apiKeyFitsField
                ? [
                    {
                      name: '⚠️ One-Time API Key (save now — shown once)',
                      value: apiKeySpoiler,
                      inline: false,
                    },
                  ]
                : []),
            ],
            footer: 'Use /guardian add to add more guardians',
            timestamp: true,
          }
        ),
        { ephemeral: true }
      )
    );

    logger.info('Resource registered', { resourceId: resource.id, ownerId: userId });
  } catch (error) {
    logger.error('Failed to register resource', error);

    await interaction.reply(
      embedReply(
        errorEmbed('❌ Registration Failed', 'Failed to register resource. Please try again.'),
        { ephemeral: true }
      )
    );
  }
}
