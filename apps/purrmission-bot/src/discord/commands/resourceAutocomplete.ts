import type { AutocompleteInteraction } from 'discord.js';
import type { CommandContext } from './context.js';

const MAX_AUTOCOMPLETE_RESULTS = 25;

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

  const assignments = await context.repositories.guardians.findByUserId(userId);
  const validAssignments = (
    await Promise.all(
      assignments.map(async (assignment) => {
        if (assignment.role !== 'OWNER' || !context.repositories.projects) {
          return assignment;
        }
        const linkedEnv = await context.repositories.projects.findEnvironmentByResourceId(
          assignment.resourceId
        );
        if (!linkedEnv) {
          return assignment;
        }
        const project = await context.repositories.projects.findById(linkedEnv.projectId);
        return project?.ownerId === userId ? assignment : null;
      })
    )
  ).filter((g): g is NonNullable<typeof g> => g !== null);

  if (validAssignments.length === 0) {
    await interaction.respond([]);
    return true;
  }

  const resourceIds = [...new Set(validAssignments.map((a) => a.resourceId))];
  const resources = await context.repositories.resources.findMetadataManyByIds(resourceIds);

  const filteredResources = query
    ? resources.filter(
        (resource) =>
          resource.name.toLowerCase().includes(query) || resource.id.toLowerCase().includes(query)
      )
    : resources;

  await interaction.respond(
    filteredResources.slice(0, MAX_AUTOCOMPLETE_RESULTS).map((resource) => ({
      name: resource.name,
      value: resource.id,
    }))
  );

  return true;
}
