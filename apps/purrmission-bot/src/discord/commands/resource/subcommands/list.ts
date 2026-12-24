import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { getValidGuardianAssignmentsForUser } from '../../../../domain/policy.js';

export async function handleResourceList(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const userId = interaction.user.id;

  const validAssignments = await getValidGuardianAssignmentsForUser(context.repositories, userId);

  if (validAssignments.length === 0) {
    await interaction.reply({
      content: 'You do not own or guard any resources yet.',
      ephemeral: true,
    });
    return;
  }

  const resourceIds = [...new Set(validAssignments.map((g) => g.resourceId))];
  const resources = await context.repositories.resources.findMetadataManyByIds(resourceIds);

  if (resources.length === 0) {
    await interaction.reply({
      content: 'You do not own or guard any resources (orphaned records found).',
      ephemeral: true,
    });
    return;
  }

  const guardianByResourceId = new Map(validAssignments.map((g) => [g.resourceId, g]));
  const lines = ['**📋 Your Resources:**', ''];
  for (const r of resources) {
    const userGuardian = guardianByResourceId.get(r.id);
    const isOwner = userGuardian?.role === 'OWNER';
    const roleBadge = isOwner ? '👑 Owner' : '🛡️ Guardian';
    lines.push(`• **${r.name}** (\`${r.id}\`) — ${roleBadge}`);
  }

  await interaction.reply({
    content: lines.join('\n'),
    ephemeral: true,
  });
}
