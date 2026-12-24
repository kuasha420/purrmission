import type { AutocompleteInteraction } from 'discord.js';
import type { CommandContext } from '../context.js';
import { DISCORD_LIMITS, truncate } from '../../ui/format.js';

/**
 * Handle autocomplete for /2fa commands (account names).
 */
export async function handleTwoFaAutocomplete(
  interaction: AutocompleteInteraction,
  context: CommandContext
): Promise<void> {
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommand !== 'get' && subcommand !== 'update') {
    return;
  }

  const focusedOption = interaction.options.getFocused(true);
  if (focusedOption.name !== 'account') {
    return;
  }

  const query = focusedOption.value.trim().toLowerCase();
  const ownerDiscordUserId = interaction.user.id;
  const { totp: totpRepository } = context.repositories;

  // Load personal accounts visible to this user:
  const personalAccounts =
    await totpRepository.findMetadataByOwnerDiscordUserId(ownerDiscordUserId);

  // Filter by query against accountName or issuer (case-insensitive substring match)
  const filtered = personalAccounts.filter(
    (account) =>
      account.accountName.toLowerCase().includes(query) ||
      (account.issuer?.toLowerCase().includes(query) ?? false)
  );

  const choices = filtered.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((account) => ({
    name: truncate(
      account.issuer ? `${account.accountName} (${account.issuer})` : account.accountName,
      DISCORD_LIMITS.AUTOCOMPLETE_NAME
    ),
    value: account.accountName,
  }));

  await interaction.respond(choices);
}

/**
 * Alias for backward compatibility.
 */
export const handle2FAAutocomplete = handleTwoFaAutocomplete;
