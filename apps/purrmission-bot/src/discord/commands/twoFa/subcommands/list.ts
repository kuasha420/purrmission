import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { embedReply, infoEmbed } from '../../../ui/format.js';

export async function handleList2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const ownerDiscordUserId = interaction.user.id;
  const { totp: totpRepository } = context.repositories;

  const personalAccounts =
    await totpRepository.findMetadataByOwnerDiscordUserId(ownerDiscordUserId);

  if (personalAccounts.length === 0) {
    await interaction.reply(
      embedReply(
        infoEmbed('👤 Your 2FA Accounts', "You don't have any 2FA accounts yet.", {
          footer: 'Use /2fa add to store your first TOTP account',
        }),
        { ephemeral: true }
      )
    );
    return;
  }

  const lines = personalAccounts.map((account) =>
    account.issuer
      ? `• **${account.accountName}** — ${account.issuer}`
      : `• **${account.accountName}**`
  );

  await interaction.reply(
    embedReply(
      infoEmbed('👤 Your 2FA Accounts', lines.join('\n'), {
        footer: `${personalAccounts.length} account${personalAccounts.length === 1 ? '' : 's'} • Use /2fa get to receive a code via DM`,
      }),
      { ephemeral: true }
    )
  );
}
