/**
 * Handler for /access command.
 *
 * Request and manage access to protected resources (request, approve, deny).
 */

import {
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type AutocompleteInteraction,
} from 'discord.js';

import type { CommandContext } from './context.js';
import { handleRequestAccess } from './requestAccess.js';
import { handleDecisionCommand } from './decision.js';
import { handleResourceIdAutocomplete } from './resourceAutocomplete.js';
import { getValidGuardianAssignmentsForUser, hasCapability } from '../../domain/policy.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import { DISCORD_LIMITS, embedReply, errorEmbed, inlineCode, truncate } from '../ui/format.js';

export const accessCommand = new SlashCommandBuilder()
  .setName('access')
  .setDescription('Request and manage access to protected resources')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('request')
      .setDescription('Request scoped access to a protected resource')
      .addStringOption((option) =>
        option
          .setName('resource-id')
          .setDescription('ID of the resource to request access to')
          .setRequired(true)
          .setAutocomplete(true)
      )
      .addStringOption((option) =>
        option
          .setName('action')
          .setDescription('Type of access to request')
          .setRequired(true)
          .addChoices(
            { name: 'Secret field', value: 'secret.value.read' },
            { name: 'Linked 2FA code', value: 'totp.code.read' }
          )
      )
      .addStringOption((option) =>
        option
          .setName('field-name')
          .setDescription('Exact secret field name (required for Secret field requests)')
          .setRequired(false)
          .setAutocomplete(true)
      )
      .addStringOption((option) =>
        option
          .setName('reason')
          .setDescription('Reason for requesting access')
          .setRequired(false)
          .setMaxLength(500)
      )
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('approve')
      .setDescription('Approve a pending access request (autocomplete supported)')
      .addStringOption((option) =>
        option
          .setName('request-id')
          .setDescription('The ID of the request to approve')
          .setRequired(true)
          .setAutocomplete(true)
      )
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('deny')
      .setDescription('Deny a pending access request (autocomplete supported)')
      .addStringOption((option) =>
        option
          .setName('request-id')
          .setDescription('The ID of the request to deny')
          .setRequired(true)
          .setAutocomplete(true)
      )
  );

/**
 * Handle /access subcommands.
 */
export async function handleAccessCommand(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();

  switch (subcommand) {
    case 'request':
      await handleRequestAccess(interaction, context);
      return;
    case 'approve':
      await handleDecisionCommand(interaction, context.services, 'APPROVE');
      return;
    case 'deny':
      await handleDecisionCommand(interaction, context.services, 'DENY');
      return;
    default:
      await interaction.reply(
        embedReply(
          errorEmbed('❌ Unknown Subcommand', `Unknown subcommand: ${inlineCode(subcommand)}`),
          { ephemeral: true }
        )
      );
  }
}

/**
 * Handle autocomplete for /access commands:
 * - `request` -> `resource-id`, `field-name` (authorized metadata-only; zero decryption)
 * - `approve` / `deny` -> `request-id` (pending non-expired requests caller can view/decide)
 */
export async function handleAccessAutocomplete(
  interaction: AutocompleteInteraction,
  context: CommandContext
): Promise<void> {
  if (await handleResourceIdAutocomplete(interaction, context)) {
    return;
  }

  const subcommand = interaction.options.getSubcommand(false);
  const focusedOption = interaction.options.getFocused(true);
  const userId = interaction.user.id;
  const principal = createDiscordPrincipal(userId, interaction.id);
  const query = String(focusedOption.value).trim().toLowerCase();

  if (subcommand === 'request' && focusedOption.name === 'field-name') {
    const action = interaction.options.getString('action');
    const resourceId = interaction.options.getString('resource-id');
    if (action === 'totp.code.read' || !resourceId) {
      await interaction.respond([]);
      return;
    }

    const canReadMetadata = await hasCapability(
      context.repositories,
      principal,
      'secret.metadata.read',
      { resourceId }
    );
    if (!canReadMetadata.allowed) {
      await interaction.respond([]);
      return;
    }

    const fields = await context.repositories.resourceFields.findMetadataByResourceId(resourceId);
    const filtered = query ? fields.filter((f) => f.name.toLowerCase().includes(query)) : fields;

    await interaction.respond(
      filtered.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((f) => ({
        name: truncate(f.name, DISCORD_LIMITS.AUTOCOMPLETE_NAME),
        value: f.name,
      }))
    );
    return;
  }

  if ((subcommand === 'approve' || subcommand === 'deny') && focusedOption.name === 'request-id') {
    const assignments = await getValidGuardianAssignmentsForUser(context.repositories, userId);
    if (assignments.length === 0) {
      await interaction.respond([]);
      return;
    }

    const candidateIds = [...new Set(assignments.map((a) => a.resourceId))];
    const authorizedIds = (
      await Promise.all(
        candidateIds.map(async (resourceId) => {
          const decision = await hasCapability(
            context.repositories,
            principal,
            'request.queue.view',
            { resourceId }
          );
          return decision.allowed ? resourceId : null;
        })
      )
    ).filter((id): id is string => id !== null);

    if (authorizedIds.length === 0) {
      await interaction.respond([]);
      return;
    }

    const resources = await context.repositories.resources.findMetadataManyByIds(authorizedIds);
    const resourceNameById = new Map(resources.map((r) => [r.id, r.name]));

    const pendingNested = await Promise.all(
      authorizedIds.map((resourceId) =>
        context.repositories.approvalRequests.findPendingByResourceId(resourceId)
      )
    );

    const now = new Date();
    const candidates = pendingNested
      .flat()
      .filter((req) => (!req.expiresAt || req.expiresAt > now) && req.requesterId !== userId);

    const decidable = (
      await Promise.all(
        candidates.map(async (req) => {
          const decision = await hasCapability(context.repositories, principal, 'request.decide', {
            resourceId: req.resourceId,
            requestId: req.id,
          });
          return decision.allowed ? req : null;
        })
      )
    ).filter((req): req is (typeof candidates)[number] => req !== null);

    const choices = decidable
      .map((req) => {
        const resName = resourceNameById.get(req.resourceId) ?? req.resourceId;
        const target =
          req.canonicalKeySet && req.canonicalKeySet.length > 0
            ? req.canonicalKeySet.join(', ')
            : (req.targetKey ?? (req.action === 'totp.code.read' ? '2FA code' : req.action));
        const label = `${resName} • ${target} (${req.id.slice(0, 8)})`;
        return {
          name: truncate(label, DISCORD_LIMITS.AUTOCOMPLETE_NAME),
          value: req.id,
          searchText: `${resName} ${target} ${req.id} ${req.action}`.toLowerCase(),
        };
      })
      .filter((item) => (!query ? true : item.searchText.includes(query)))
      .slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES)
      .map(({ name, value }) => ({ name, value }));

    await interaction.respond(choices);
    return;
  }

  await interaction.respond([]);
}
