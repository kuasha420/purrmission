import type { AutocompleteInteraction } from 'discord.js';
import type { CommandContext } from './context.js';
import { getValidGuardianAssignmentsForUser } from '../../domain/policy.js';
import { DISCORD_LIMITS, truncate } from '../ui/format.js';

export async function handleResourceIdAutocomplete(
  interaction: AutocompleteInteraction,
  context: CommandContext
): Promise<boolean> {
  const focusedOption = interaction.options.getFocused(true);

  if (focusedOption.name !== 'resource-id') {
    return false;
  }

  const query = String(focusedOption.value).trim().toLowerCase();
  const userId = interaction.user.id;

  const validAssignments = await getValidGuardianAssignmentsForUser(context.repositories, userId);

  if (validAssignments.length === 0) {
    await interaction.respond([]);
    return true;
  }

  const resourceIds = [...new Set(validAssignments.map((a) => a.resourceId))];
  const resources = await context.repositories.resources.findMetadataManyByIds(resourceIds);

  const nameCounts = new Map<string, number>();
  for (const resource of resources) {
    nameCounts.set(resource.name, (nameCounts.get(resource.name) ?? 0) + 1);
  }

  const filteredResources = query
    ? resources.filter(
        (resource) =>
          resource.name.toLowerCase().includes(query) || resource.id.toLowerCase().includes(query)
      )
    : resources;

  await interaction.respond(
    filteredResources.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((resource) => {
      const isDuplicate = (nameCounts.get(resource.name) ?? 0) > 1;
      const label = isDuplicate ? `${resource.name} (${resource.id.slice(0, 8)})` : resource.name;
      return {
        name: truncate(label, DISCORD_LIMITS.AUTOCOMPLETE_NAME),
        value: resource.id,
      };
    })
  );

  return true;
}
