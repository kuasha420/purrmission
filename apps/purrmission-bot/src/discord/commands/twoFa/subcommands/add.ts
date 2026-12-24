import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { createTOTPAccountFromSecret, createTOTPAccountFromUri } from '../../../../domain/totp.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import {
  embedReply,
  errorEmbed,
  inlineCode,
  successEmbed,
  warningEmbed,
} from '../../../ui/format.js';

export async function handleAdd2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const account = interaction.options.getString('account', true);
  const mode = interaction.options.getString('mode', true);
  const uri = interaction.options.getString('uri', false) ?? undefined;
  const secret = interaction.options.getString('secret', false) ?? undefined;
  const issuer = interaction.options.getString('issuer', false) ?? undefined;

  const ownerDiscordUserId = interaction.user.id;
  const principal = createDiscordPrincipal(ownerDiscordUserId, interaction.id);

  try {
    let createdAccountName: string;
    let createdIssuer: string | undefined;
    let modeLabel: string;

    if (mode === 'uri') {
      if (!uri) {
        await interaction.reply(
          embedReply(
            errorEmbed(
              '❌ Missing URI',
              `You selected mode ${inlineCode('uri')} but did not provide a ${inlineCode('uri')} value (expected ${inlineCode('otpauth://totp/...')}).`
            ),
            { ephemeral: true }
          )
        );
        return;
      }

      const accountData = createTOTPAccountFromUri(ownerDiscordUserId, uri);
      // Override account name if provided manually
      accountData.accountName = account;

      if (issuer) {
        accountData.issuer = issuer;
      }

      const created = await context.services.resource.createTOTPAccount(accountData, principal);
      createdAccountName = created.accountName;
      createdIssuer = created.issuer;
      modeLabel = 'URI';
    } else if (mode === 'secret') {
      if (!secret) {
        await interaction.reply(
          embedReply(
            errorEmbed(
              '❌ Missing Secret',
              `You selected mode ${inlineCode('secret')} but did not provide a ${inlineCode('secret')} value (Base32 characters ${inlineCode('A-Z, 2-7')}).`
            ),
            { ephemeral: true }
          )
        );
        return;
      }

      const accountData = createTOTPAccountFromSecret(ownerDiscordUserId, account, secret, issuer);
      const created = await context.services.resource.createTOTPAccount(accountData, principal);
      createdAccountName = created.accountName;
      createdIssuer = created.issuer;
      modeLabel = 'Secret';
    } else if (mode === 'qr') {
      // QR mode stub for now
      await interaction.reply(
        embedReply(
          warningEmbed(
            '📷 QR Mode Not Yet Available',
            `QR code parsing is not implemented yet. Please use ${inlineCode('uri')} or ${inlineCode('secret')} mode for now.`
          ),
          { ephemeral: true }
        )
      );
      return;
    } else {
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Unsupported Mode',
            `Please choose ${inlineCode('uri')}, ${inlineCode('secret')}, or ${inlineCode('qr')}.`
          ),
          { ephemeral: true }
        )
      );
      return;
    }

    await interaction.reply(
      embedReply(
        successEmbed('✅ 2FA Account Added', undefined, {
          fields: [
            { name: 'Account', value: `**${createdAccountName}**`, inline: true },
            { name: 'Mode', value: modeLabel, inline: true },
            { name: 'Scope', value: '🔒 Personal', inline: true },
            ...(createdIssuer ? [{ name: 'Issuer', value: createdIssuer, inline: true }] : []),
          ],
          footer: 'Retrieve codes anytime with /2fa get',
          timestamp: true,
        }),
        { ephemeral: true }
      )
    );
  } catch (error) {
    logger.error('Failed to add 2FA account', { error });
    await interaction.reply(
      embedReply(
        errorEmbed(
          '❌ Failed to Add 2FA Account',
          `Please check your input format:\n• **URI mode:** ${inlineCode('otpauth://totp/...')}\n• **Secret mode:** Base32 characters (${inlineCode('A-Z, 2-7')})`
        ),
        { ephemeral: true }
      )
    );
  }
}
