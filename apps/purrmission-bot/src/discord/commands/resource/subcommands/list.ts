import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { getValidGuardianAssignmentsForUser } from '../../../../domain/policy.js';
import { embedReply, formatRoleBadge, infoEmbed, inlineCode } from '../../../ui/format.js';

export async function handleResourceList(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const userId = interaction.user.id;

  const validAssignments = await getValidGuardianAssignmentsForUser(context.repositories, userId);

  if (validAssignments.length === 0) {
    await interaction.reply(
      embedReply(
        infoEmbed('📋 Your Protected Resources', 'You do not own or guard any resources yet.', {
          footer: 'Use /resource register to create your first protected resource',
        }),
        { ephemeral: true }
      )
    );
    return;
  }

  const resourceIds = [...new Set(validAssignments.map((g) => g.resourceId))];
  const resources = await context.repositories.resources.findMetadataManyByIds(resourceIds);

  if (resources.length === 0) {
    await interaction.reply(
      embedReply(
        infoEmbed(
          '📋 Your Protected Resources',
          'You do not own or guard any resources (orphaned records found).',
          { footer: 'Use /resource register to create a protected resource' }
        ),
        { ephemeral: true }
      )
    );
    return;
  }

  const guardianByResourceId = new Map(validAssignments.map((g) => [g.resourceId, g]));
  const lines = resources.map((r) => {
    const userGuardian = guardianByResourceId.get(r.id);
    const roleBadge = formatRoleBadge(userGuardian?.role === 'OWNER' ? 'OWNER' : 'GUARDIAN');
    const totpPill = r.totpAccountId ? ' • 🔢 2FA Linked' : '';
    return `• **${r.name}** (${inlineCode(r.id)}) — ${roleBadge}${totpPill}`;
  });

  await interaction.reply(
    embedReply(
      infoEmbed('📋 Your Protected Resources', lines.join('\n'), {
        footer: `${resources.length} resource${resources.length === 1 ? '' : 's'} • Use /resource fields list or /resource 2fa get`,
      }),
      { ephemeral: true }
    )
  );
}
