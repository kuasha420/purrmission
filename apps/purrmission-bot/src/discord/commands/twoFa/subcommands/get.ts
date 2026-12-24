import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { getTOTPWindowInfo } from '../../../../domain/totp.js';
import { rateLimiter } from '../../../../infra/rateLimit.js';
import { sendDmEmbedOrFallback } from '../helpers.js';
import {
  DISCORD_LIMITS,
  discordTimestamp,
  embedReply,
  errorEmbed,
  inlineCode,
  secretEmbed,
  spoilerCode,
  warningEmbed,
} from '../../../ui/format.js';

export async function handleGet2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const accountName = interaction.options.getString('account', true);
  const getBackup = interaction.options.getBoolean('backup', false) ?? false;
  const requesterId = interaction.user.id;
  const principal = createDiscordPrincipal(requesterId, interaction.id);
  const { totp: totpRepository } = context.repositories;

  // Rate Limit Check
  const rateLimitKey = `req:2fa:${requesterId}`;
  if (!rateLimiter.check(rateLimitKey)) {
    await interaction.reply(
      embedReply(
        warningEmbed(
          '⏱️ Slow down',
          'You are requesting 2FA codes too quickly. Please wait a moment.'
        ),
        { ephemeral: true }
      )
    );

    await context.services.audit.log({
      eventFamily: 'AUTHORIZATION',
      eventType: 'TOTP_ACCESS_THROTTLED',
      surface: 'DISCORD',
      operation: 'totp.get',
      outcomeCode: 'DENIED',
      capability: getBackup ? 'totp.recovery.read' : 'totp.code.read',
      decisionCode: 'DENY',
      reasonCode: 'INSUFFICIENT_SCOPES',
      authoritySources: [],
      targetType: 'TOTP_ACCOUNT',
      targetId: accountName,
      actorType: principal.type,
      principalId: principal.id,
      actorId: requesterId,
      authKind: principal.authKind,
      correlationId: interaction.id,
      payload: { reason: 'Rate limit exceeded', accountName },
    });
    return;
  }

  // Resolve account: personal only (global shared-TOTP catalog removed)
  const account = await totpRepository.findMetadataByOwnerAndName(requesterId, accountName);

  if (!account) {
    await interaction.reply(
      embedReply(
        errorEmbed('❌ Account Not Found', 'No matching 2FA account found that you can access.'),
        { ephemeral: true }
      )
    );
    return;
  }

  if (getBackup) {
    let recoveryKey: string;
    try {
      recoveryKey = await context.services.resource.revealTOTPRecoveryKey(account.id, principal);
    } catch (error) {
      if (error instanceof Error && error.message.includes('No recovery key')) {
        await interaction.reply(
          embedReply(
            errorEmbed(
              '❌ No Backup Key Found',
              `No backup key found for **${account.accountName}**. You can add one with ${inlineCode('/2fa update')}.`
            ),
            { ephemeral: true }
          )
        );
        return;
      }
      throw error;
    }

    const formattedKey = spoilerCode(recoveryKey);
    const fitsField = formattedKey.length <= DISCORD_LIMITS.EMBED_FIELD_VALUE;
    const backupEmbed = secretEmbed(
      `🔑 Backup Recovery Key — ${account.accountName}`,
      fitsField ? undefined : formattedKey,
      {
        fields: [
          ...(account.issuer ? [{ name: 'Issuer', value: account.issuer, inline: true }] : []),
          ...(fitsField ? [{ name: 'Recovery Key', value: formattedKey, inline: false }] : []),
        ],
        footer: 'Keep this key safe and do not share it',
        timestamp: true,
      }
    );

    await sendDmEmbedOrFallback(
      interaction,
      backupEmbed,
      `Your backup key for **${account.accountName}** has been sent via DM.`,
      'Failed to DM backup key:'
    );
    return;
  }

  // Generate TOTP code
  const code = await context.services.resource.revealPersonalTOTPCode(account.id, principal);
  const windowInfo = getTOTPWindowInfo();
  const rolloverNote = windowInfo.remainingSeconds <= 5 ? '\n⚠️ Rolling over soon' : '';

  const totpEmbed = secretEmbed(`🔐 TOTP Code — ${account.accountName}`, undefined, {
    fields: [
      { name: 'Code', value: spoilerCode(code), inline: true },
      {
        name: 'Expires',
        value: `${discordTimestamp(windowInfo.expiresAtUnix, 'R')} (${windowInfo.remainingSeconds}s left)${rolloverNote}`,
        inline: true,
      },
      ...(account.issuer ? [{ name: 'Issuer', value: account.issuer, inline: true }] : []),
    ],
    footer: 'Do not share this code',
    timestamp: true,
  });

  await sendDmEmbedOrFallback(
    interaction,
    totpEmbed,
    `Your TOTP code for **${account.accountName}** has been sent via DM.`,
    'Failed to DM TOTP code:'
  );
}
