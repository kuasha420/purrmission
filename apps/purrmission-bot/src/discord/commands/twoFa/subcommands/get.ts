import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { getTOTPWindowInfo } from '../../../../domain/totp.js';
import { rateLimiter } from '../../../../infra/rateLimit.js';
import { sendDmEmbedOrFallback } from '../helpers.js';
import {
  DISCORD_LIMITS,
  chunkSecretForDm,
  discordTimestamp,
  embedReply,
  errorEmbed,
  inlineCode,
  secretEmbed,
  spoilerCode,
  successEmbed,
  warningEmbed,
} from '../../../ui/format.js';
import { logger } from '../../../../logging/logger.js';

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
    const baseFields = account.issuer
      ? [{ name: 'Issuer', value: account.issuer, inline: true }]
      : [];

    if (formattedKey.length <= DISCORD_LIMITS.EMBED_FIELD_VALUE) {
      const backupEmbed = secretEmbed(
        `🔑 Backup Recovery Key — ${account.accountName}`,
        undefined,
        {
          fields: [...baseFields, { name: 'Recovery Key', value: formattedKey, inline: false }],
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

    if (formattedKey.length <= DISCORD_LIMITS.EMBED_DESCRIPTION) {
      const backupEmbed = secretEmbed(
        `🔑 Backup Recovery Key — ${account.accountName}`,
        formattedKey,
        {
          fields: baseFields,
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

    // Very large backup key (>4KB): send header embed + un-truncated spoilered chunks via DM
    try {
      const dm = await interaction.user.createDM();
      await dm.send({
        embeds: [
          secretEmbed(
            `🔑 Backup Recovery Key — ${account.accountName}`,
            `Value exceeds a single Discord embed (${recoveryKey.length} chars) — delivered below in full.`,
            {
              fields: baseFields,
              footer: 'Keep this key safe and do not share it',
              timestamp: true,
            }
          ),
        ],
      });
      for (const chunkMessage of chunkSecretForDm(recoveryKey)) {
        await dm.send({ content: chunkMessage });
      }
      await interaction.reply(
        embedReply(
          successEmbed(
            '📬 Sent to your DMs',
            `Your backup key for **${account.accountName}** has been sent via DM.`
          ),
          { ephemeral: true }
        )
      );
    } catch (error) {
      logger.error('Failed to DM backup key:', error);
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
