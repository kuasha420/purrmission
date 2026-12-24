/**
 * Discord.js client setup and configuration.
 *
 * This module creates and configures the Discord client with the
 * appropriate intents and event handlers.
 */

import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  type Interaction,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type Message,
} from 'discord.js';
import { logger } from '../logging/logger.js';
import type { Services } from '../domain/services.js';
import { handleSlashCommand, handleAutocomplete } from './commands/index.js';
import { handleApprovalButton } from './interactions/approvalButtons.js';

import type { Repositories } from '../domain/repositories.js';
import { correlationStorage } from '../logging/correlationContext.js';
import { hasCapability } from '../domain/policy.js';
import { createDiscordPrincipal } from '../domain/principal.js';
import {
  COLORS,
  DISCORD_LIMITS,
  createEmbed,
  discordTimestamp,
  embedReply,
  errorEmbed,
  inlineCode,
  truncate,
} from './ui/format.js';

/**
 * Dependencies for the Discord client.
 */
export interface DiscordClientDeps {
  services: Services;
  repositories: Repositories;
}

/**
 * Create and configure the Discord client.
 *
 * @param deps - Dependencies for command/interaction handlers
 * @returns Configured Discord client
 */
export function createDiscordClient(deps: DiscordClientDeps): Client {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      // Note: MessageContent intent requires privileged intent approval
      // for production bots. Uncomment if needed and approved.
      // GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  // Ready event
  client.once(Events.ClientReady, (readyClient) => {
    logger.info(`Discord bot ready! Logged in as ${readyClient.user.tag}`);
    logger.info(`Bot is in ${readyClient.guilds.cache.size} guild(s)`);
  });

  // Interaction handler
  client.on(Events.InteractionCreate, async (interaction: Interaction) => {
    await correlationStorage.run(
      { correlationId: interaction.id, surface: 'DISCORD' },
      async () => {
        try {
          // Handle slash commands
          if (interaction.isChatInputCommand()) {
            await handleChatInputCommand(interaction, deps);
            return;
          }

          // Handle autocomplete
          if (interaction.isAutocomplete()) {
            await handleAutocomplete(interaction, {
              services: deps.services,
              repositories: deps.repositories,
            });
            return;
          }

          // Handle button interactions
          if (interaction.isButton()) {
            await handleButtonInteraction(interaction, deps);
            return;
          }

          // TODO: Handle other interaction types as needed
          // - Select menus
          // - Modal submissions
          // - Autocomplete
        } catch (error) {
          logger.error('Error handling interaction', {
            interactionId: interaction.id,
            error: error instanceof Error ? error.message : String(error),
          });

          // Try to respond with an error message
          try {
            if (interaction.isRepliable()) {
              const payload = embedReply(
                errorEmbed('❌ Request Failed', 'An error occurred while processing your request.'),
                { ephemeral: true }
              );
              if (interaction.replied || interaction.deferred) {
                await interaction.followUp(payload);
              } else {
                await interaction.reply(payload);
              }
            }
          } catch {
            // Ignore errors when trying to send error response
          }
        }
      }
    );
  });

  // Error event
  client.on(Events.Error, (error) => {
    logger.error('Discord client error', { error: error.message });
  });

  // Warning event
  client.on(Events.Warn, (message) => {
    logger.warn('Discord client warning', { message });
  });

  // Message event listener for DMs
  client.on(Events.MessageCreate, async (message: Message) => {
    try {
      // Resolve partial message if necessary
      if (message.partial) {
        try {
          await message.fetch();
        } catch (err) {
          logger.warn('Failed to fetch partial DM message', {
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
      }

      // Guard against missing author
      if (!message.author || message.author.bot) return;

      // Check if the message is in a DM channel (i.e. not in a guild)
      if (message.guildId !== null) return;

      // Guard against missing content
      if (!message.content) return;

      const content = message.content.trim().toLowerCase();

      // Route help command
      if (content === 'help' || content === '/help') {
        logger.info('Handling DM help request', { userId: message.author.id });
        const helpEmbed = createEmbed({
          title: '🐾 Purrmission Bot DM Help Guide',
          description:
            'I am a security and approval gate bot. Use slash commands in your server or quick text commands right here in DMs.',
          color: COLORS.BRAND,
          fields: [
            {
              name: 'Slash Commands',
              value: [
                `• ${inlineCode('/resource')} — Register resources, manage encrypted fields, and link 2FA`,
                `• ${inlineCode('/2fa')} — Store personal TOTP accounts and receive codes via DM`,
                `• ${inlineCode('/guardian')} — Add, remove, or list resource guardians`,
                `• ${inlineCode('/access')} — Request, approve, or deny scoped access`,
                `• ${inlineCode('/project member')} — Manage project members and roles`,
                `• ${inlineCode('/auth login')} — Approve a Pawthy CLI session`,
                `• ${inlineCode('/check-dm-connectivity')} — Test DM delivery settings`,
              ].join('\n'),
              inline: false,
            },
            {
              name: 'DM Commands',
              value: [
                `• ${inlineCode('help')} or ${inlineCode('/help')} — Show this help guide`,
                `• ${inlineCode('status')} or ${inlineCode('/status')} — View your guarded resources and pending approvals`,
              ].join('\n'),
              inline: false,
            },
            {
              name: 'Approvals',
              value:
                'When an access request is created for a resource you guard, I will DM you an interactive approval card with **Approve** and **Deny** buttons.',
              inline: false,
            },
            {
              name: 'Troubleshooting',
              value: `Not receiving DMs? Run ${inlineCode('/check-dm-connectivity')} and confirm server DMs are enabled in **User Settings → Privacy & Safety**.`,
              inline: false,
            },
          ],
          footer: 'Purrmission',
        });
        await message.reply({ embeds: [helpEmbed] });
        return;
      }

      // Route status command
      if (content === 'status' || content === '/status') {
        await correlationStorage.run(
          { correlationId: message.id, surface: 'DISCORD' },
          async () => {
            logger.info('Handling DM status request', { userId: message.author.id });

            const userId = message.author.id;
            const principal = createDiscordPrincipal(userId, message.id);

            // Fetch candidate guardian assignments and authorize each through canonical policy
            const assignments = await deps.repositories.guardians.findByUserId(userId);
            const candidateIds = [...new Set(assignments.map((a) => a.resourceId))];
            const authorizedIds = (
              await Promise.all(
                candidateIds.map(async (resourceId) => {
                  const decision = await hasCapability(
                    deps.repositories,
                    principal,
                    'request.queue.view',
                    { resourceId }
                  );
                  return decision.allowed ? resourceId : null;
                })
              )
            ).filter((id): id is string => id !== null);
            const validResources =
              await deps.repositories.resources.findMetadataManyByIds(authorizedIds);

            const resourceNameById = new Map(validResources.map((r) => [r.id, r.name]));
            let guardedList = '_None. You are not registered as a guardian for any resources._';
            let pendingList = '_No pending approval requests waiting for you._';
            let pendingCount = 0;

            if (validResources.length > 0) {
              const maxDisplay = 15;
              const displayedResources = validResources.slice(0, maxDisplay);
              guardedList = displayedResources
                .map((r) => `• **${r.name}** (${inlineCode(r.id)})`)
                .join('\n');
              if (validResources.length > maxDisplay) {
                guardedList += `\n_…and ${validResources.length - maxDisplay} more resources_`;
              }

              // Fetch pending approval requests for authorized queue resources
              const pendingRequestsNested = await Promise.all(
                authorizedIds.map((resourceId) =>
                  deps.repositories.approvalRequests.findPendingByResourceId(resourceId)
                )
              );

              // Filter out requests that have already expired in real-time
              const now = new Date();
              const pendingRequests = pendingRequestsNested
                .flat()
                .filter((req) => !req.expiresAt || req.expiresAt > now);
              pendingCount = pendingRequests.length;

              if (pendingRequests.length > 0) {
                const displayedPending = pendingRequests.slice(0, maxDisplay);
                pendingList = displayedPending
                  .map((req) => {
                    const resName = resourceNameById.get(req.resourceId);
                    const resourceLabel = resName
                      ? `**${resName}** (${inlineCode(req.resourceId)})`
                      : inlineCode(req.resourceId);
                    const targetLabel =
                      req.canonicalKeySet && req.canonicalKeySet.length > 0
                        ? inlineCode(req.canonicalKeySet.join(', '))
                        : req.targetKey
                          ? inlineCode(req.targetKey)
                          : req.action === 'totp.code.read'
                            ? 'Linked 2FA code'
                            : inlineCode(req.action);
                    const expiryText = req.expiresAt
                      ? ` • Expires ${discordTimestamp(req.expiresAt, 'R')}`
                      : '';
                    return `• ${resourceLabel} — ${targetLabel} • ${inlineCode(req.id)}${expiryText}`;
                  })
                  .join('\n');
                if (pendingRequests.length > maxDisplay) {
                  pendingList += `\n_…and ${pendingRequests.length - maxDisplay} more pending requests_`;
                }
              }
            }

            const statusEmbed = createEmbed({
              title: '🐾 Purrmission Bot Status Report',
              color: COLORS.BRAND,
              fields: [
                {
                  name: `🛡️ Guarded Resources (${validResources.length})`,
                  value: truncate(guardedList, DISCORD_LIMITS.EMBED_FIELD_VALUE),
                  inline: false,
                },
                {
                  name: `⏳ Pending Approvals (${pendingCount})`,
                  value: truncate(pendingList, DISCORD_LIMITS.EMBED_FIELD_VALUE),
                  inline: false,
                },
              ],
              footer:
                'To approve or deny, use /access approve <request-id> or /access deny <request-id>',
              timestamp: true,
            });

            await message.reply({ embeds: [statusEmbed] });
          }
        );
        return;
      }
    } catch (error) {
      logger.error('Error handling DM message', {
        authorId: message.author?.id ?? 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        await message.reply({
          embeds: [
            errorEmbed('❌ Message Error', 'An error occurred while processing your message.'),
          ],
        });
      } catch {
        // Ignore
      }
    }
  });

  return client;
}

/**
 * Handle chat input (slash) commands.
 */
async function handleChatInputCommand(
  interaction: ChatInputCommandInteraction,
  deps: DiscordClientDeps
): Promise<void> {
  logger.debug('Received slash command', {
    commandName: interaction.commandName,
    userId: interaction.user.id,
    guildId: interaction.guildId,
  });

  await handleSlashCommand(interaction, {
    services: deps.services,
    repositories: deps.repositories,
  });
}

/**
 * Handle button interactions.
 */
async function handleButtonInteraction(
  interaction: ButtonInteraction,
  deps: DiscordClientDeps
): Promise<void> {
  // Check if this is a purrmission button
  if (interaction.customId.startsWith('purrmission:')) {
    logger.debug('Received approval button interaction', {
      customId: interaction.customId,
      userId: interaction.user.id,
    });

    await handleApprovalButton(interaction, deps.services, deps.repositories, interaction.client);
    return;
  }

  // Ignore other button interactions
  logger.debug('Ignoring unknown button interaction', {
    customId: interaction.customId,
  });
}
