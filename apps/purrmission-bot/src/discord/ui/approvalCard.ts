/**
 * Single source of truth for approval request cards and resolved approval updates.
 * Shared across `outbox_worker.ts`, `approvalButtons.ts`, and `commands/decision.ts`.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type APIEmbed,
  type Embed,
} from 'discord.js';
import type { ApprovalDecision, ApprovalRequest } from '../../domain/models.js';
import {
  COLORS,
  DISCORD_LIMITS,
  codeBlock,
  createEmbed,
  discordTimestamp,
  formatActionLabel,
  inlineCode,
  truncate,
} from './format.js';

export interface ApprovalRequestMessage {
  embeds: [EmbedBuilder];
  components: [ActionRowBuilder<ButtonBuilder>];
}

export interface ResolvedApprovalUpdate {
  content: string;
  embeds: [EmbedBuilder];
  components: [ActionRowBuilder<ButtonBuilder>];
}

/**
 * Build the rich guardian approval request DM card with Approve/Deny buttons.
 */
export function buildApprovalRequestMessage(
  request: ApprovalRequest,
  resourceId: string,
  resourceName?: string
): ApprovalRequestMessage {
  const targetSummary =
    request.canonicalKeySet && request.canonicalKeySet.length > 0
      ? request.canonicalKeySet.join(', ')
      : request.targetKey;

  const resourceDisplay = resourceName
    ? `**${resourceName}**\n${inlineCode(resourceId)}`
    : inlineCode(resourceId);

  const fields = [
    { name: 'Resource', value: resourceDisplay, inline: true },
    { name: 'Action', value: formatActionLabel(request.action), inline: true },
    ...(targetSummary ? [{ name: 'Target', value: inlineCode(targetSummary), inline: true }] : []),
    { name: 'Requester', value: `<@${request.requesterId}>`, inline: true },
    {
      name: 'Expires',
      value: `${discordTimestamp(request.expiresAt, 'R')} (${discordTimestamp(request.expiresAt, 't')})`,
      inline: true,
    },
    ...(request.reason
      ? [{ name: 'Reason', value: truncate(request.reason, 500), inline: false }]
      : []),
    { name: 'Request ID', value: inlineCode(request.id), inline: false },
  ];

  const embed = createEmbed({
    title: '🔐 Approval Request — Pending',
    color: COLORS.WARNING,
    fields,
    footer: 'Use the buttons below or /access approve | /access deny',
    timestamp: request.createdAt ?? true,
  });

  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`purrmission:approve:${request.id}`)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success)
      .setEmoji('✅'),
    new ButtonBuilder()
      .setCustomId(`purrmission:deny:${request.id}`)
      .setLabel('Deny')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('❌')
  );

  return {
    embeds: [embed],
    components: [buttons],
  };
}

/**
 * Build the updated approval card message after an APPROVE or DENY decision.
 */
export function buildResolvedApprovalUpdate(
  originalEmbed: APIEmbed | Embed | undefined,
  decision: ApprovalDecision,
  actorUserId: string,
  requestId: string
): ResolvedApprovalUpdate {
  const isApproved = decision === 'APPROVE';
  const statusEmoji = isApproved ? '✅' : '❌';
  const statusText = isApproved ? 'APPROVED' : 'DENIED';
  const statusTitle = isApproved ? 'Approved' : 'Denied';
  const statusColor = isApproved ? COLORS.SUCCESS : COLORS.ERROR;
  const nowSec = Math.floor(Date.now() / 1000);

  const updatedEmbed = originalEmbed
    ? EmbedBuilder.from(originalEmbed)
    : createEmbed({ title: '🔐 Approval Request' });

  updatedEmbed
    .setTitle(truncate(`🔐 Approval Request — ${statusTitle}`, DISCORD_LIMITS.EMBED_TITLE))
    .setColor(statusColor)
    .addFields({
      name: 'Decision',
      value: `${statusEmoji} **${statusText}** by <@${actorUserId}> • ${discordTimestamp(nowSec, 'R')}`,
      inline: false,
    })
    .setTimestamp();

  const approveButton = new ButtonBuilder()
    .setCustomId(`purrmission:approve:${requestId}`)
    .setLabel(isApproved ? 'Approved' : 'Approve')
    .setStyle(ButtonStyle.Success)
    .setEmoji('✅')
    .setDisabled(true);

  const denyButton = new ButtonBuilder()
    .setCustomId(`purrmission:deny:${requestId}`)
    .setLabel(isApproved ? 'Deny' : 'Denied')
    .setStyle(ButtonStyle.Danger)
    .setEmoji('❌')
    .setDisabled(true);

  const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    approveButton,
    denyButton
  );

  return {
    content: '',
    embeds: [updatedEmbed],
    components: [disabledRow],
  };
}

/**
 * Create a simple embed for an approval request (retained for backward compatibility).
 */
export function createApprovalEmbed(
  resourceName: string,
  context: Record<string, unknown>,
  expiresAt: Date | null
): EmbedBuilder {
  const fields = [
    {
      name: 'Context',
      value: truncate(
        codeBlock(JSON.stringify(context, null, 2), 'json'),
        DISCORD_LIMITS.EMBED_FIELD_VALUE
      ),
      inline: false,
    },
  ];

  if (expiresAt) {
    fields.push({
      name: 'Expires',
      value: discordTimestamp(expiresAt, 'R'),
      inline: true,
    });
  }

  return createEmbed({
    title: '🔐 Approval Request',
    description: `A new approval request has been received for **${resourceName}**.`,
    color: COLORS.WARNING,
    fields,
    timestamp: true,
  });
}
