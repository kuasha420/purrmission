import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COLORS,
  DISCORD_LIMITS,
  chunkSecretForDm,
  codeBlock,
  createEmbed,
  discordTimestamp,
  embedReply,
  errorEmbed,
  formatActionLabel,
  formatDomainErrorEmbed,
  formatRoleBadge,
  formatStatusBadge,
  infoEmbed,
  inlineCode,
  secretEmbed,
  spoilerBlock,
  spoilerCode,
  successEmbed,
  truncate,
  warningEmbed,
} from './format.js';
import { buildApprovalRequestMessage, buildResolvedApprovalUpdate } from './approvalCard.js';
import {
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from '../../domain/errors.js';
import type { ApprovalRequest } from '../../domain/models.js';

describe('discord/ui/format', () => {
  it('truncates strings safely within hard limits', () => {
    assert.equal(truncate('hello', 10), 'hello');
    assert.equal(truncate('hello world', 5), 'hell…');
    assert.equal(truncate('hello world', 5).length, 5);
    assert.equal(truncate('hello', 0), '');
    assert.equal(truncate('hello', 1, '...'), '.');
  });

  it('formats inlineCode without breaking on newlines or backticks', () => {
    assert.equal(inlineCode('abc-123'), '`abc-123`');
    assert.equal(inlineCode('line1\nline2'), '`line1 line2`');
    assert.equal(inlineCode('has `tick`'), '`` has `tick` ``');
    assert.equal(inlineCode('a``b'), '```a``b```');
  });

  it('formats non-sensitive codeBlock safely', () => {
    assert.equal(codeBlock('{"a":1}', 'json'), '```json\n{"a":1}\n```');
    assert.equal(codeBlock('foo ``` bar', 'text'), '```text\nfoo `\u200b`` bar\n```');
  });

  it('wraps single-line secrets in spoilerCode without zero-width corruption', () => {
    assert.equal(spoilerCode('123456'), '||`123456`||');
    assert.equal(spoilerCode('abc-def-ghi'), '||`abc-def-ghi`||');
    assert.ok(!spoilerCode('123456').includes('\u200b'));
  });

  it('handles backticks, ||, long strings, and multi-line secrets without mutating them', () => {
    const withTick = 'pw`with`ticks';
    const tickResult = spoilerCode(withTick);
    assert.equal(tickResult, '||``pw`with`ticks``||');
    assert.ok(!tickResult.includes('\u200b'));

    const withLeadingTick = '`leading';
    assert.equal(spoilerCode(withLeadingTick), '||`` `leading ``||');

    const withPipe = 'secret||value';
    const pipeResult = spoilerCode(withPipe);
    assert.ok(pipeResult.includes(withPipe));
    assert.ok(pipeResult.includes('```text'));
    assert.ok(!pipeResult.startsWith('||'));
    assert.ok(!pipeResult.includes('\u200b'));

    const longSecret = 'a'.repeat(81);
    assert.equal(spoilerCode(longSecret), `||\`\`\`text\n${longSecret}\n\`\`\`||`);

    const multiLine = 'line1\nline2';
    assert.equal(spoilerCode(multiLine), '||```text\nline1\nline2\n```||');

    const withTripleTick = 'before ``` after';
    const tripleResult = spoilerBlock(withTripleTick, 'text');
    assert.ok(tripleResult.includes(withTripleTick));
    assert.ok(tripleResult.startsWith('````text\n'));
    assert.ok(!tripleResult.includes('\u200b'));

    const withBoth = 'a || b ``` c';
    const bothResult = spoilerBlock(withBoth, 'text');
    assert.ok(bothResult.includes(withBoth));
    assert.ok(bothResult.startsWith('````text\n'));
    assert.ok(!bothResult.includes('\u200b'));
    assert.match(bothResult, /Contains `\|\|` and triple backticks/);
    assert.ok(!bothResult.includes('_Contains `||` and ```'));

    // Short single-line secret with both || and ``` delegates to spoilerBlock consistently
    assert.equal(spoilerCode(withBoth), bothResult);

    // Triple backticks only uses plain-text disclaimer (no unclosed ``` inside italics)
    assert.match(tripleResult, /Contains triple backticks/);
    assert.ok(!tripleResult.includes('_Contains ```'));
  });

  it('chunks large secrets safely within DISCORD_LIMITS.CONTENT even with || and backtick runs', () => {
    const trickySecret = `${'a'.repeat(1880)}||${'`'.repeat(12)}b`.repeat(3);
    const chunks = chunkSecretForDm(trickySecret);

    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) {
      assert.ok(
        chunk.length <= DISCORD_LIMITS.CONTENT,
        `Chunk length ${chunk.length} exceeds ${DISCORD_LIMITS.CONTENT}`
      );
      assert.ok(!chunk.includes('\u200b'));
    }

    // Reconstruct raw secret from chunk contents to prove zero truncation/mutation
    const extracted = chunks
      .map((chunk) => {
        const fenced = /^\|?\|?(`{3,})text\n([\s\S]*)\n\1\|?\|?(?:\n_.*_)?$/.exec(chunk);
        if (fenced) return fenced[2];
        const inline = /^\|\|(`+)(?: )?([\s\S]*?)(?: )?\1\|\|$/.exec(chunk);
        assert.ok(inline, `Unexpected chunk format: ${chunk.slice(0, 40)}`);
        return inline[2];
      })
      .join('');
    assert.equal(extracted, trickySecret);

    // Empty secret returns a valid spoiler block within limits
    assert.equal(chunkSecretForDm('').length, 1);
    assert.ok(chunkSecretForDm('')[0].length <= DISCORD_LIMITS.CONTENT);
  });

  it('formats Discord timestamps from Date and Unix seconds', () => {
    const date = new Date(1700000000999);
    assert.equal(discordTimestamp(date), '<t:1700000000:R>');
    assert.equal(discordTimestamp(date, 't'), '<t:1700000000:t>');
    assert.equal(discordTimestamp(1700000042.9, 'F'), '<t:1700000042:F>');
  });

  it('formats role, action, and status badges', () => {
    assert.equal(formatRoleBadge('OWNER'), '👑 Owner');
    assert.equal(formatRoleBadge('GUARDIAN'), '🛡️ Guardian');
    assert.equal(formatRoleBadge('WRITER'), '✏️ Writer');
    assert.equal(formatRoleBadge('READER'), '👁️ Reader');

    assert.match(formatActionLabel('secret.value.read'), /Secret Field/);
    assert.match(formatActionLabel('totp.code.read'), /Linked 2FA Code/);
    assert.equal(formatActionLabel('custom.op'), '`custom.op`');

    assert.equal(formatStatusBadge('PENDING'), '⏳ PENDING');
    assert.equal(formatStatusBadge('APPROVED'), '✅ APPROVED');
    assert.equal(formatStatusBadge('DENIED'), '❌ DENIED');
    assert.equal(formatStatusBadge('EXPIRED'), '⌛ EXPIRED');
    assert.equal(formatStatusBadge('CANCELLED'), '🚫 CANCELLED');
  });

  it('enforces all Discord embed limits automatically in createEmbed', () => {
    const manyFields = Array.from({ length: 30 }, (_, i) => ({
      name: i === 0 ? '' : 'N'.repeat(300),
      value: i === 0 ? '' : 'V'.repeat(1200),
      inline: i % 2 === 0,
    }));

    const embed = createEmbed({
      title: 'T'.repeat(300),
      description: 'D'.repeat(5000),
      color: COLORS.BRAND,
      fields: manyFields,
      footer: 'F'.repeat(2500),
      timestamp: true,
    }).toJSON();

    assert.equal(embed.title?.length, DISCORD_LIMITS.EMBED_TITLE);
    assert.equal(embed.description?.length, DISCORD_LIMITS.EMBED_DESCRIPTION);
    assert.equal(embed.fields?.length, DISCORD_LIMITS.EMBED_FIELDS_MAX);
    assert.equal(embed.fields?.[0].name, '—');
    assert.equal(embed.fields?.[0].value, '—');
    assert.equal(embed.fields?.[1].name.length, DISCORD_LIMITS.EMBED_FIELD_NAME);
    assert.equal(embed.fields?.[1].value.length, DISCORD_LIMITS.EMBED_FIELD_VALUE);
    assert.equal(embed.footer?.text.length, DISCORD_LIMITS.EMBED_FOOTER);
    assert.ok(embed.timestamp);
  });

  it('applies semantic colors across helper embed builders', () => {
    assert.equal(successEmbed('ok').toJSON().color, COLORS.SUCCESS);
    assert.equal(errorEmbed('err').toJSON().color, COLORS.ERROR);
    assert.equal(warningEmbed('warn').toJSON().color, COLORS.WARNING);
    assert.equal(infoEmbed('info').toJSON().color, COLORS.INFO);
    assert.equal(secretEmbed('sec').toJSON().color, COLORS.SECRET);

    const reply = embedReply(successEmbed('ok'), {
      ephemeral: true,
      allowedMentions: { users: [] },
    });
    assert.equal(reply.ephemeral, true);
    assert.deepEqual(reply.allowedMentions, { users: [] });
    assert.equal(reply.embeds?.length, 1);
  });

  it('maps typed domain errors with formatDomainErrorEmbed', () => {
    assert.equal(formatDomainErrorEmbed(new RateLimitError('slow')).toJSON().color, COLORS.WARNING);
    assert.equal(formatDomainErrorEmbed(new ValidationError('bad')).toJSON().color, COLORS.ERROR);
    assert.equal(formatDomainErrorEmbed(new ForbiddenError('no')).toJSON().color, COLORS.ERROR);
    assert.equal(formatDomainErrorEmbed(new NotFoundError('missing')).toJSON().color, COLORS.ERROR);
    assert.equal(formatDomainErrorEmbed(new Error('boom')).toJSON().color, COLORS.ERROR);
  });
});

describe('discord/ui/approvalCard', () => {
  it('builds consistent pending and resolved approval cards', () => {
    const request: ApprovalRequest = {
      id: 'req-12345678-abcd',
      resourceId: 'res-999',
      status: 'PENDING',
      requesterId: 'user-req-1',
      action: 'secret.value.read',
      targetKey: 'API_TOKEN',
      reason: 'R'.repeat(600),
      createdAt: new Date(1700000000000),
      expiresAt: new Date(1700000900000),
    };

    const pending = buildApprovalRequestMessage(request, 'res-999', 'Prod DB');
    const pendingEmbed = pending.embeds[0].toJSON();
    assert.equal(pendingEmbed.color, COLORS.WARNING);
    assert.equal(pendingEmbed.title, '🔐 Approval Request — Pending');
    const reasonField = pendingEmbed.fields?.find((f) => f.name === 'Reason');
    assert.equal(reasonField?.value.length, 500);
    const expiresField = pendingEmbed.fields?.find((f) => f.name === 'Expires');
    assert.match(expiresField?.value ?? '', /<t:1700000900:R>/);
    assert.equal(pending.components[0].components.length, 2);

    const approved = buildResolvedApprovalUpdate(pendingEmbed, 'APPROVE', 'guardian-1', request.id);
    assert.equal(approved.content, '');
    assert.equal(approved.embeds[0].toJSON().color, COLORS.SUCCESS);
    assert.equal(approved.embeds[0].toJSON().title, '🔐 Approval Request — Approved');
    const decisionField = approved.embeds[0].toJSON().fields?.find((f) => f.name === 'Decision');
    assert.match(decisionField?.value ?? '', /APPROVED/);
    assert.match(decisionField?.value ?? '', /<@guardian-1>/);
    assert.match(decisionField?.value ?? '', /<t:\d+:R>/);
    assert.equal(approved.components[0].components[0].data.disabled, true);
    assert.equal(approved.components[0].components[1].data.disabled, true);
  });
});
