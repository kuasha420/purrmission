/**
 * Handler for /project command.
 *
 * Manages project settings and members.
 */

import {
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandGroupBuilder,
} from 'discord.js';

import type { CommandContext } from './context.js';
import { logger } from '../../logging/logger.js';
import { ProjectMemberRole } from '../../domain/models.js';
import { createDiscordPrincipal } from '../../domain/principal.js';
import type { Services } from '../../domain/services.js';
import { ForbiddenError, NotFoundError } from '../../domain/ports.js';
import {
  DISCORD_LIMITS,
  embedReply,
  errorEmbed,
  formatDomainErrorEmbed,
  formatRoleBadge,
  infoEmbed,
  inlineCode,
  successEmbed,
  truncate,
} from '../ui/format.js';

export const projectCommand = new SlashCommandBuilder()
  .setName('project')
  .setDescription('Manage project settings and members')
  .addSubcommandGroup((group: SlashCommandSubcommandGroupBuilder) =>
    group
      .setName('member')
      .setDescription('Manage project members')
      .addSubcommand((subcommand) =>
        subcommand
          .setName('add')
          .setDescription('Add a member to a project')
          .addStringOption((option) =>
            option
              .setName('project_id')
              .setDescription('Select a project (autocomplete supported)')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addUserOption((option) =>
            option.setName('user').setDescription('The user to add').setRequired(true)
          )
          .addStringOption((option) =>
            option
              .setName('role')
              .setDescription('Access role (default: READER)')
              .addChoices(
                { name: 'Reader (Read-Only)', value: 'READER' },
                { name: 'Writer (Read/Write)', value: 'WRITER' }
              )
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('remove')
          .setDescription('Remove a member from a project')
          .addStringOption((option) =>
            option
              .setName('project_id')
              .setDescription('Select a project (autocomplete supported)')
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addUserOption((option) =>
            option.setName('user').setDescription('The user to remove').setRequired(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('list')
          .setDescription('List all members of a project')
          .addStringOption((option) =>
            option
              .setName('project_id')
              .setDescription('Select a project (autocomplete supported)')
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
  );

/**
 * Handle /project autocomplete (`project_id` via visibility-filtered `DomainPorts.listProjects`).
 */
export async function handleProjectAutocomplete(
  interaction: AutocompleteInteraction,
  context: CommandContext
): Promise<void> {
  const focusedOption = interaction.options.getFocused(true);
  if (focusedOption.name !== 'project_id') {
    await interaction.respond([]);
    return;
  }

  const subcommand = interaction.options.getSubcommand(false);
  const query = String(focusedOption.value).trim().toLowerCase();
  const userId = interaction.user.id;
  const principal = createDiscordPrincipal(userId, interaction.id);

  try {
    const projects = await context.services.ports.listProjects(principal, interaction.id);
    const scopedProjects =
      subcommand === 'add' || subcommand === 'remove'
        ? projects.filter((p) => p.ownerId === userId)
        : projects;

    const filtered = query
      ? scopedProjects.filter(
          (p) => p.name.toLowerCase().includes(query) || p.id.toLowerCase().includes(query)
        )
      : scopedProjects;

    await interaction.respond(
      filtered.slice(0, DISCORD_LIMITS.AUTOCOMPLETE_CHOICES).map((p) => ({
        name: truncate(`${p.name} (${p.id.slice(0, 8)})`, DISCORD_LIMITS.AUTOCOMPLETE_NAME),
        value: p.id,
      }))
    );
  } catch (error) {
    logger.warn('Failed to autocomplete projects', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    await interaction.respond([]);
  }
}

/**
 * Handle /project subcommands.
 */
export async function handleProjectCommand(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const subcommandGroup = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand();

  switch (subcommandGroup) {
    case 'member':
      switch (subcommand) {
        case 'add':
          await handleAddMember(interaction, context.services);
          return;
        case 'remove':
          await handleRemoveMember(interaction, context.services);
          return;
        case 'list':
          await handleListMembers(interaction, context.services);
          return;
        default:
          await interaction.reply(
            embedReply(
              errorEmbed(
                '❌ Unknown Subcommand',
                `Unknown project member subcommand: ${inlineCode(subcommand)}`
              ),
              { ephemeral: true }
            )
          );
          return;
      }
    default:
      await interaction.reply(
        embedReply(
          errorEmbed(
            '❌ Unknown Subcommand Group',
            `Unknown subcommand group: ${inlineCode(String(subcommandGroup))}`
          ),
          { ephemeral: true }
        )
      );
  }
}

/**
 * Handle adding a member to a project.
 */
export async function handleAddMember(
  interaction: ChatInputCommandInteraction,
  services: Services
) {
  await interaction.deferReply({ ephemeral: true });

  const projectId = interaction.options.getString('project_id', true);
  const targetUser = interaction.options.getUser('user', true);
  const roleInput = interaction.options.getString('role');
  const role: ProjectMemberRole = roleInput === 'WRITER' ? 'WRITER' : 'READER';
  const actorId = interaction.user.id;
  const principal = createDiscordPrincipal(actorId, interaction.id);

  try {
    const project = await services.ports.getProject(principal, projectId, interaction.id);
    if (!project) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }

    await services.ports.addProjectMember(
      principal,
      {
        projectId,
        memberUserId: targetUser.id,
        role,
      },
      interaction.id
    );

    await interaction.editReply({
      embeds: [
        successEmbed('✅ Project Member Added', undefined, {
          fields: [
            {
              name: 'Project',
              value: `**${project.name}**\n${inlineCode(projectId)}`,
              inline: true,
            },
            { name: 'Member', value: `<@${targetUser.id}>`, inline: true },
            { name: 'Role', value: formatRoleBadge(role), inline: true },
          ],
          timestamp: true,
        }),
      ],
    });
    logger.info('Added project member', { projectId, targetUserId: targetUser.id, role, actorId });
  } catch (error) {
    if (error instanceof ForbiddenError) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Access Denied', 'You must be the project owner to add members.')],
      });
      return;
    }
    if (error instanceof NotFoundError) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }
    logger.error('Failed to add project member', { error });
    await interaction.editReply({
      embeds: [
        formatDomainErrorEmbed(
          error,
          '❌ Failed to Add Member',
          'An error occurred while adding the member.'
        ),
      ],
    });
  }
}

/**
 * Handle removing a member from a project.
 */
export async function handleRemoveMember(
  interaction: ChatInputCommandInteraction,
  services: Services
) {
  await interaction.deferReply({ ephemeral: true });

  const projectId = interaction.options.getString('project_id', true);
  const targetUser = interaction.options.getUser('user', true);
  const actorId = interaction.user.id;
  const principal = createDiscordPrincipal(actorId, interaction.id);

  try {
    const project = await services.ports.getProject(principal, projectId, interaction.id);
    if (!project) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }

    await services.ports.removeProjectMember(principal, projectId, targetUser.id, interaction.id);

    await interaction.editReply({
      embeds: [
        successEmbed('✅ Project Member Removed', undefined, {
          fields: [
            {
              name: 'Project',
              value: `**${project.name}**\n${inlineCode(projectId)}`,
              inline: true,
            },
            { name: 'Member', value: `<@${targetUser.id}>`, inline: true },
          ],
          timestamp: true,
        }),
      ],
    });
    logger.info('Removed project member', { projectId, targetUserId: targetUser.id, actorId });
  } catch (error) {
    if (error instanceof ForbiddenError) {
      await interaction.editReply({
        embeds: [
          errorEmbed('❌ Access Denied', 'You must be the project owner to remove members.'),
        ],
      });
      return;
    }
    if (error instanceof NotFoundError) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }
    logger.error('Failed to remove project member', { error });
    await interaction.editReply({
      embeds: [
        formatDomainErrorEmbed(
          error,
          '❌ Failed to Remove Member',
          'An error occurred while removing the member.'
        ),
      ],
    });
  }
}

/**
 * Handle listing members of a project.
 */
export async function handleListMembers(
  interaction: ChatInputCommandInteraction,
  services: Services
) {
  await interaction.deferReply({ ephemeral: true });

  const projectId = interaction.options.getString('project_id', true);
  const actorId = interaction.user.id;
  const principal = createDiscordPrincipal(actorId, interaction.id);

  try {
    const project = await services.ports.getProject(principal, projectId, interaction.id);
    if (!project) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }

    const members = await services.ports.listProjectMembers(principal, projectId, interaction.id);

    if (members.length === 0) {
      await interaction.editReply({
        embeds: [
          infoEmbed(`👥 Members — ${project.name}`, `Project **${project.name}** has no members.`, {
            fields: [{ name: 'Project ID', value: inlineCode(projectId), inline: true }],
            footer: 'Use /project member add to invite members',
          }),
        ],
      });
      return;
    }

    const memberList = members
      .map(
        (m: { userId: string; role: ProjectMemberRole }) =>
          `• <@${m.userId}> — ${formatRoleBadge(m.role)}`
      )
      .join('\n');

    await interaction.editReply({
      embeds: [
        infoEmbed(`👥 Members — ${project.name}`, memberList, {
          fields: [{ name: 'Project ID', value: inlineCode(projectId), inline: true }],
          footer: `${members.length} member${members.length === 1 ? '' : 's'}`,
        }),
      ],
      allowedMentions: { users: [] },
    });
  } catch (error) {
    if (error instanceof ForbiddenError) {
      await interaction.editReply({
        embeds: [
          errorEmbed('❌ Access Denied', 'You do not have access to view members of this project.'),
        ],
      });
      return;
    }
    if (error instanceof NotFoundError) {
      await interaction.editReply({
        embeds: [errorEmbed('❌ Project Not Found', `Project not found: ${inlineCode(projectId)}`)],
      });
      return;
    }
    logger.error('Failed to list project members', { error });
    await interaction.editReply({
      embeds: [
        formatDomainErrorEmbed(
          error,
          '❌ Failed to List Members',
          'An error occurred while listing members.'
        ),
      ],
    });
  }
}
