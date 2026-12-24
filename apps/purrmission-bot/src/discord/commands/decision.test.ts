import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { EmbedBuilder, type APIEmbed } from 'discord.js';
import type { Services } from '../../domain/services.js';
import type { ApprovalDecision, ApprovalRequest } from '../../domain/models.js';
import {
  createMockChatInputInteraction,
  createMockDiscordClient,
  extractDiscordText,
} from '../../test/discordMock.js';
import { COLORS } from '../ui/format.js';
import { handleDecisionCommand } from './decision.js';

function createDecisionServices(overrides: {
  recordApprovalDecision?: Services['ports']['recordApprovalDecision'];
  getApprovalRequest?: Services['ports']['getApprovalRequest'];
}): Services {
  return {
    ports: {
      recordApprovalDecision:
        overrides.recordApprovalDecision ?? (async () => ({ success: true as const })),
      getApprovalRequest: overrides.getApprovalRequest ?? (async () => null),
    },
  } as unknown as Services;
}

describe('handleDecisionCommand', () => {
  for (const decision of ['APPROVE', 'DENY'] as ApprovalDecision[]) {
    const pastTense = decision === 'APPROVE' ? 'APPROVED' : 'DENIED';
    const titleWord = decision === 'APPROVE' ? 'Approved' : 'Denied';
    const expectedColor = decision === 'APPROVE' ? COLORS.SUCCESS : COLORS.ERROR;

    describe(decision, () => {
      it(`records ${decision} and updates the original Discord message embed`, async () => {
        const editedMessages: Array<{
          content?: string;
          embeds?: Array<EmbedBuilder | { data?: APIEmbed; title?: string; color?: number }>;
          components?: Array<{ components: Array<{ data: { disabled?: boolean } }> }>;
        }> = [];
        const originalEmbed = new EmbedBuilder().setTitle('Access Request');
        const message = {
          id: 'msg-1',
          embeds: [{ data: originalEmbed.toJSON() }],
          edit: async (payload: {
            content?: string;
            embeds?: Array<EmbedBuilder | { data?: APIEmbed; title?: string; color?: number }>;
            components?: Array<{ components: Array<{ data: { disabled?: boolean } }> }>;
          }) => {
            editedMessages.push(payload);
            return {};
          },
        };
        const client = createMockDiscordClient({
          fetchChannel: async () => ({
            isTextBased: () => true,
            messages: { fetch: async () => message },
          }),
        });
        const handle = createMockChatInputInteraction({
          id: 'corr-1',
          userId: 'guardian-1',
          client,
          options: { strings: { 'request-id': 'req-123' } },
        });
        const recordFn = mock.fn<Services['ports']['recordApprovalDecision']>(async () => ({
          success: true,
        }));
        const services = createDecisionServices({
          recordApprovalDecision: recordFn,
          getApprovalRequest: async () =>
            ({
              id: 'req-123',
              resourceId: 'res-1',
              discordChannelId: 'chan-1',
              discordMessageId: 'msg-1',
            }) as ApprovalRequest,
        });

        await handleDecisionCommand(handle.interaction, services, decision);

        assert.equal(recordFn.mock.callCount(), 1);
        assert.equal(recordFn.mock.calls[0].arguments[1], 'req-123');
        assert.equal(recordFn.mock.calls[0].arguments[2], decision);
        assert.equal(handle.replyCalls.length, 1);
        const reply = handle.replyCalls[0];
        assert.ok(typeof reply === 'object' && extractDiscordText(reply).includes(pastTense));
        assert.equal(reply.ephemeral, true);

        assert.equal(editedMessages.length, 1);
        const editedEmbed =
          editedMessages[0].embeds?.[0] instanceof EmbedBuilder
            ? editedMessages[0].embeds[0].toJSON()
            : undefined;
        assert.equal(editedMessages[0].content, '');
        assert.equal(editedEmbed?.color, expectedColor);
        assert.match(editedEmbed?.title ?? '', new RegExp(titleWord));
        assert.match(extractDiscordText(editedMessages[0]), new RegExp(pastTense));
        assert.match(extractDiscordText(editedMessages[0]), /<t:\d+:R>/);
        assert.equal(editedMessages[0].components?.[0].components[0].data.disabled, true);
        assert.equal(editedMessages[0].components?.[0].components[1].data.disabled, true);
      });

      it(`handles service failure for ${decision}`, async () => {
        const handle = createMockChatInputInteraction({
          userId: 'guardian-1',
          options: { strings: { 'request-id': 'req-123' } },
        });
        const services = createDecisionServices({
          recordApprovalDecision: async () => ({ success: false, error: 'Not found' }),
        });

        await handleDecisionCommand(handle.interaction, services, decision);

        assert.equal(handle.replyCalls.length, 1);
        assert.match(
          extractDiscordText(handle.replyCalls[0]),
          new RegExp(`Failed to ${decision.toLowerCase()} request`, 'i')
        );
      });

      it(`replies on exception when interaction is unreplied (${decision})`, async () => {
        const handle = createMockChatInputInteraction({
          userId: 'guardian-1',
          options: { strings: { 'request-id': 'req-123' } },
          replied: false,
          deferred: false,
        });
        const services = createDecisionServices({
          recordApprovalDecision: async () => {
            throw new Error('Database error');
          },
        });

        await handleDecisionCommand(handle.interaction, services, decision);

        assert.equal(handle.replyCalls.length, 1);
        assert.equal(handle.followUpCalls.length, 0);
        assert.match(extractDiscordText(handle.replyCalls[0]), /unexpected error/i);
      });

      it(`follows up on exception when interaction is already deferred (${decision})`, async () => {
        const handle = createMockChatInputInteraction({
          userId: 'guardian-1',
          options: { strings: { 'request-id': 'req-123' } },
          deferred: true,
        });
        const services = createDecisionServices({
          recordApprovalDecision: async () => {
            throw new Error('Database error');
          },
        });

        await handleDecisionCommand(handle.interaction, services, decision);

        assert.equal(handle.replyCalls.length, 0);
        assert.equal(handle.followUpCalls.length, 1);
        assert.match(extractDiscordText(handle.followUpCalls[0]), /unexpected error/i);
      });
    });
  }
});
