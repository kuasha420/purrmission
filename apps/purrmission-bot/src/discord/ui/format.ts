/**
 * Shared Discord UI kit: semantic palette, hard-limit enforcement, spoiler/copy-paste helpers,
 * live timestamp formatting, badges, and embed builders.
 */

import {
  EmbedBuilder,
  type ActionRowBuilder,
  type ButtonBuilder,
  type InteractionReplyOptions,
  type MessageMentionOptions,
} from 'discord.js';
import type { ApprovalStatus } from '../../domain/models.js';
import {
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from '../../domain/errors.js';

export const COLORS = {
  BRAND: 0x7c3aed, // Purrmission violet (help, status, general brand cards)
  SUCCESS: 0x22c55e, // Emerald green (confirmations, approved state, DM ok)
  WARNING: 0xf59e0b, // Amber (pending approvals, DM fallback, rate limits, expiring soon)
  ERROR: 0xef4444, // Rose red (denials, validation/auth failures, rejected state)
  INFO: 0x3b82f6, // Sky blue (lists, empty states, informational replies)
  SECRET: 0x1e1b4b, // Deep indigo (sensitive DM deliveries: TOTP, fields, recovery keys, API keys)
} as const;

export const DISCORD_LIMITS = {
  CONTENT: 2000,
  EMBED_TITLE: 256,
  EMBED_DESCRIPTION: 4096,
  EMBED_FIELD_NAME: 256,
  EMBED_FIELD_VALUE: 1024,
  EMBED_FOOTER: 2048,
  EMBED_FIELDS_MAX: 25,
  AUTOCOMPLETE_NAME: 100,
  AUTOCOMPLETE_CHOICES: 25,
} as const;

export const DEFAULT_FOOTER = 'Purrmission';

/**
 * Clamp text safely to a maximum length, guaranteeing `result.length <= maxLength`.
 */
export function truncate(text: string, maxLength: number, ellipsis = '…'): string {
  if (maxLength <= 0) {
    return '';
  }
  if (text.length <= maxLength) {
    return text;
  }
  if (ellipsis.length >= maxLength) {
    return ellipsis.slice(0, maxLength);
  }
  return `${text.slice(0, maxLength - ellipsis.length)}${ellipsis}`;
}

/**
 * Find the shortest backtick sequence strictly longer than any contiguous backtick run in `value`.
 */
function fenceFor(value: string, minLength: number): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '`') {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }
  return '`'.repeat(Math.max(minLength, maxRun + 1));
}

/**
 * Format a non-sensitive copyable ID, slug, or command hint as single-line inline code.
 */
export function inlineCode(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ');
  if (!singleLine.includes('`')) {
    return `\`${singleLine}\``;
  }
  const fence = fenceFor(singleLine, 2);
  const needsPadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    singleLine.startsWith(' ') ||
    singleLine.endsWith(' ');
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

/**
 * Format non-sensitive multi-line output, CLI snippets, or JSON in a fenced code block.
 * Note: Escapes accidental internal triple backticks only for non-sensitive content; NEVER use on secrets.
 */
export function codeBlock(value: string, lang = ''): string {
  const safeValue = value.replace(/```/g, '`\u200b``');
  return `\`\`\`${lang}\n${safeValue}\n\`\`\``;
}

/**
 * Build a plain (unspoilered) fenced code block without mutating `value`, choosing a backtick
 * fence longer than any run inside `value` so copy-paste stays exact.
 */
function unmutatedCodeBlock(value: string, lang = 'text'): string {
  const fence = fenceFor(value, 3);
  return `${fence}${lang}\n${value}\n${fence}`;
}

/**
 * Format multi-line sensitive values, one-time API keys, and long secrets inside a Discord spoiler
 * wrapping a fenced code block (giving Discord's native one-click Copy button on reveal).
 *
 * NEVER injects `\u200b` zero-width characters inside secrets!
 * Note: `||` MUST remain on the same line immediately flanking opening/closing fences.
 */
export function spoilerBlock(value: string, lang = 'text'): string {
  const hasSpoilerDelimiter = value.includes('||');
  const hasTripleBacktick = value.includes('```');

  if (hasSpoilerDelimiter && hasTripleBacktick) {
    return `${unmutatedCodeBlock(value, lang)}\n_Contains \`||\` and triple backticks — shown in code block to preserve exact copy-paste value._`;
  }
  if (hasSpoilerDelimiter) {
    return `${unmutatedCodeBlock(value, lang)}\n_Contains \`||\` — shown in code block to preserve exact copy-paste value._`;
  }
  if (hasTripleBacktick) {
    return `${unmutatedCodeBlock(value, lang)}\n_Contains triple backticks — shown in code block to preserve exact copy-paste value._`;
  }

  return `||\`\`\`${lang}\n${value}\n\`\`\`||`;
}

/**
 * Format single-line sensitive values (6-digit TOTP codes, short recovery keys, tokens/fields)
 * as a spoiler-wrapped inline code span for safe reveal and effortless copying.
 *
 * Automatically delegates multi-line, >80-char, or `||`-containing values to `spoilerBlock`.
 * NEVER injects `\u200b` zero-width characters inside secrets!
 */
export function spoilerCode(value: string): string {
  if (value.includes('\n') || value.includes('\r') || value.length > 80 || value.includes('||')) {
    return spoilerBlock(value, 'text');
  }

  if (value.includes('`')) {
    const fence = fenceFor(value, 2);
    const needsPadding =
      value.startsWith('`') || value.endsWith('`') || value.startsWith(' ') || value.endsWith(' ');
    const span = needsPadding ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`;
    return `||${span}||`;
  }

  return `||\`${value}\`||`;
}

function avoidSplitSurrogate(value: string, start: number, end: number): number {
  if (end < value.length && end > start + 1) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      return end - 1;
    }
  }
  return end;
}

/**
 * Split a sensitive value into Discord-message-safe formatted chunks where every chunk is
 * guaranteed `<= maxLength` (default `DISCORD_LIMITS.CONTENT` = 2000) without mutating or
 * truncating a single character of the original secret.
 */
export function chunkSecretForDm(value: string, maxLength = DISCORD_LIMITS.CONTENT): string[] {
  if (value.length === 0) {
    return [spoilerBlock('', 'text')];
  }

  const chunks: string[] = [];
  let offset = 0;

  while (offset < value.length) {
    const remaining = value.length - offset;
    const maxCandidateEnd = avoidSplitSurrogate(
      value,
      offset,
      offset + Math.min(remaining, maxLength)
    );

    if (spoilerCode(value.slice(offset, maxCandidateEnd)).length <= maxLength) {
      chunks.push(spoilerCode(value.slice(offset, maxCandidateEnd)));
      offset = maxCandidateEnd;
      continue;
    }

    // Binary search the largest slice whose formatted spoiler/code-block wrapper fits `maxLength`.
    let low = offset + 1;
    let high = maxCandidateEnd;
    let bestEnd = offset + 1;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidateEnd = avoidSplitSurrogate(value, offset, mid);
      if (candidateEnd <= offset) {
        low = mid + 1;
        continue;
      }
      if (spoilerCode(value.slice(offset, candidateEnd)).length <= maxLength) {
        bestEnd = candidateEnd;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    chunks.push(spoilerCode(value.slice(offset, bestEnd)));
    offset = bestEnd;
  }

  return chunks;
}

export type DiscordTimestampStyle = 'R' | 'f' | 'F' | 't' | 'T' | 'd' | 'D';

/**
 * Format a Date or Unix timestamp (seconds) as a live Discord timestamp token `<t:unix:style>`.
 */
export function discordTimestamp(
  dateOrUnixSec: Date | number,
  style: DiscordTimestampStyle = 'R'
): string {
  const unix =
    dateOrUnixSec instanceof Date
      ? Math.floor(dateOrUnixSec.getTime() / 1000)
      : Math.floor(dateOrUnixSec);
  return `<t:${unix}:${style}>`;
}

/**
 * Format a resource/project role badge.
 */
export function formatRoleBadge(role: 'OWNER' | 'GUARDIAN' | 'WRITER' | 'READER'): string {
  switch (role) {
    case 'OWNER':
      return '👑 Owner';
    case 'GUARDIAN':
      return '🛡️ Guardian';
    case 'WRITER':
      return '✏️ Writer';
    case 'READER':
      return '👁️ Reader';
  }
}

/**
 * Format an approval action label for human-readable embeds.
 */
export function formatActionLabel(action: string): string {
  switch (action) {
    case 'secret.value.read':
      return `🔑 Secret Field (${inlineCode(action)})`;
    case 'totp.code.read':
      return `🔢 Linked 2FA Code (${inlineCode(action)})`;
    default:
      return inlineCode(action);
  }
}

/**
 * Format an approval request status badge.
 */
export function formatStatusBadge(status: ApprovalStatus): string {
  switch (status) {
    case 'PENDING':
      return '⏳ PENDING';
    case 'APPROVED':
      return '✅ APPROVED';
    case 'DENIED':
      return '❌ DENIED';
    case 'EXPIRED':
      return '⌛ EXPIRED';
    case 'CANCELLED':
      return '🚫 CANCELLED';
  }
}

export interface EmbedFieldInput {
  name: string;
  value: string;
  inline?: boolean;
}

export interface EmbedOptions {
  title?: string;
  description?: string;
  color?: number;
  fields?: EmbedFieldInput[];
  footer?: string;
  timestamp?: boolean | Date;
}

type EmbedExtraOptions = Omit<EmbedOptions, 'title' | 'description' | 'color'>;

/**
 * Create a Discord EmbedBuilder with all Discord hard limits enforced automatically.
 */
export function createEmbed(options: EmbedOptions): EmbedBuilder {
  const embed = new EmbedBuilder();

  if (options.color !== undefined) {
    embed.setColor(options.color);
  }
  if (options.title !== undefined && options.title.length > 0) {
    embed.setTitle(truncate(options.title, DISCORD_LIMITS.EMBED_TITLE));
  }
  if (options.description !== undefined && options.description.length > 0) {
    embed.setDescription(truncate(options.description, DISCORD_LIMITS.EMBED_DESCRIPTION));
  }
  if (options.fields && options.fields.length > 0) {
    const safeFields = options.fields.slice(0, DISCORD_LIMITS.EMBED_FIELDS_MAX).map((field) => ({
      name: truncate(field.name.length > 0 ? field.name : '—', DISCORD_LIMITS.EMBED_FIELD_NAME),
      value: truncate(field.value.length > 0 ? field.value : '—', DISCORD_LIMITS.EMBED_FIELD_VALUE),
      inline: field.inline ?? false,
    }));
    embed.addFields(safeFields);
  }
  if (options.footer !== undefined && options.footer.length > 0) {
    embed.setFooter({ text: truncate(options.footer, DISCORD_LIMITS.EMBED_FOOTER) });
  }
  if (options.timestamp === true) {
    embed.setTimestamp();
  } else if (options.timestamp instanceof Date) {
    embed.setTimestamp(options.timestamp);
  }

  return embed;
}

export function successEmbed(
  title: string,
  description?: string,
  extra?: EmbedExtraOptions
): EmbedBuilder {
  return createEmbed({
    title,
    description,
    color: COLORS.SUCCESS,
    footer: DEFAULT_FOOTER,
    ...extra,
  });
}

export function errorEmbed(
  title: string,
  description?: string,
  extra?: EmbedExtraOptions
): EmbedBuilder {
  return createEmbed({
    title,
    description,
    color: COLORS.ERROR,
    footer: DEFAULT_FOOTER,
    ...extra,
  });
}

export function warningEmbed(
  title: string,
  description?: string,
  extra?: EmbedExtraOptions
): EmbedBuilder {
  return createEmbed({
    title,
    description,
    color: COLORS.WARNING,
    footer: DEFAULT_FOOTER,
    ...extra,
  });
}

export function infoEmbed(
  title: string,
  description?: string,
  extra?: EmbedExtraOptions
): EmbedBuilder {
  return createEmbed({
    title,
    description,
    color: COLORS.INFO,
    footer: DEFAULT_FOOTER,
    ...extra,
  });
}

export function secretEmbed(
  title: string,
  description?: string,
  extra?: EmbedExtraOptions
): EmbedBuilder {
  return createEmbed({
    title,
    description,
    color: COLORS.SECRET,
    footer: 'Do not share this value',
    ...extra,
  });
}

export function embedReply(
  embed: EmbedBuilder,
  options?: {
    ephemeral?: boolean;
    allowedMentions?: MessageMentionOptions;
    components?: ActionRowBuilder<ButtonBuilder>[];
  }
): InteractionReplyOptions {
  return {
    embeds: [embed],
    ...(options?.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}),
    ...(options?.allowedMentions ? { allowedMentions: options.allowedMentions } : {}),
    ...(options?.components ? { components: options.components } : {}),
  };
}

/**
 * Map typed domain errors to styled embeds.
 *
 * IMPORTANT: Only use where visibility is already proven (e.g., `/project member *`).
 * NEVER use this to override `OPAQUE_RESOURCE_DENIAL` or `OPAQUE_REQUEST_ERROR`.
 */
export function formatDomainErrorEmbed(
  error: unknown,
  fallbackTitle = '❌ Request Failed',
  fallbackDescription = 'An unexpected error occurred. Please try again.'
): EmbedBuilder {
  if (error instanceof RateLimitError) {
    return warningEmbed(
      '⏱️ Rate Limit Exceeded',
      error.message || 'Please wait a moment before trying again.'
    );
  }
  if (error instanceof ValidationError) {
    return errorEmbed('❌ Invalid Input', error.message);
  }
  if (error instanceof ForbiddenError) {
    return errorEmbed('❌ Access Denied', error.message || 'You do not have permission.');
  }
  if (error instanceof NotFoundError) {
    return errorEmbed('❌ Not Found', error.message || 'The requested item was not found.');
  }
  return errorEmbed(fallbackTitle, fallbackDescription);
}
