import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleProjectCommand } from './project.js';
import type { CommandContext } from './context.js';
import type { Principal } from '../../domain/models.js';
import { ForbiddenError, NotFoundError } from '../../domain/ports.js';
import { createMockChatInputInteraction, createMockUser } from '../../test/discordMock.js';

function replyText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object' && 'content' in payload) {
    return String((payload as { content?: unknown }).content ?? '');
  }
  return '';
}

describe('handleProjectCommand', () => {
  let mockContext: CommandContext;
  let addMemberCalls: Array<{
    principal: Principal;
    dto: { projectId: string; memberUserId: string; role: 'READER' | 'WRITER' };
  }>;
  let removeMemberCalls: Array<{ principal: Principal; projectId: string; memberUserId: string }>;
  let listMembersCalls: Array<{ principal: Principal; projectId: string }>;
  let getProjectImpl: (
    principal: Principal,
    projectId: string
  ) => Promise<{
    id: string;
    name: string;
    ownerId: string;
    createdAt: Date;
  } | null>;
  let addMemberImpl: (
    principal: Principal,
    dto: { projectId: string; memberUserId: string; role: 'READER' | 'WRITER' }
  ) => Promise<void>;
  let listMembersImpl: (
    principal: Principal,
    projectId: string
  ) => Promise<
    Array<{
      id: string;
      projectId: string;
      userId: string;
      role: 'READER' | 'WRITER';
      createdAt: Date;
    }>
  >;

  beforeEach(() => {
    addMemberCalls = [];
    removeMemberCalls = [];
    listMembersCalls = [];
    getProjectImpl = async (_principal, projectId) => ({
      id: projectId,
      name: 'Project One',
      ownerId: 'owner-1',
      createdAt: new Date(),
    });
    addMemberImpl = async (principal, dto) => {
      addMemberCalls.push({ principal, dto });
    };
    listMembersImpl = async (principal, projectId) => {
      listMembersCalls.push({ principal, projectId });
      return [
        {
          id: 'pm-1',
          projectId,
          userId: 'user-2',
          role: 'WRITER',
          createdAt: new Date(),
        },
      ];
    };

    mockContext = {
      services: {
        ports: {
          getProject: (principal: Principal, projectId: string) =>
            getProjectImpl(principal, projectId),
          addProjectMember: (
            principal: Principal,
            dto: { projectId: string; memberUserId: string; role: 'READER' | 'WRITER' }
          ) => addMemberImpl(principal, dto),
          removeProjectMember: async (
            principal: Principal,
            projectId: string,
            memberUserId: string
          ) => {
            removeMemberCalls.push({ principal, projectId, memberUserId });
          },
          listProjectMembers: (principal: Principal, projectId: string) =>
            listMembersImpl(principal, projectId),
        },
      },
    } as unknown as CommandContext;
  });

  it('routes /project member add with explicit WRITER and default READER roles', async () => {
    const targetUser = createMockUser({ id: 'user-2' }).user;
    const writer = createMockChatInputInteraction({
      id: 'interaction-999',
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'add',
        strings: { project_id: 'project-1', role: 'WRITER' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(writer.interaction, mockContext);

    assert.deepEqual(writer.deferReplyCalls, [{ ephemeral: true }]);
    assert.deepEqual(addMemberCalls[0]?.dto, {
      projectId: 'project-1',
      memberUserId: 'user-2',
      role: 'WRITER',
    });
    assert.match(replyText(writer.editReplyCalls[0]), /Added <@user-2> as a \*\*WRITER\*\*/);

    const reader = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'add',
        strings: { project_id: 'project-1' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(reader.interaction, mockContext);
    assert.equal(addMemberCalls[1]?.dto.role, 'READER');
  });

  it('routes /project member remove and list (populated and empty)', async () => {
    const targetUser = createMockUser({ id: 'user-2' }).user;
    const remove = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'remove',
        strings: { project_id: 'project-1' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(remove.interaction, mockContext);
    assert.equal(removeMemberCalls.length, 1);
    assert.match(
      replyText(remove.editReplyCalls[0]),
      /Removed <@user-2> from project \*\*Project One\*\*/
    );

    const list = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'list',
        strings: { project_id: 'project-1' },
      },
    });
    await handleProjectCommand(list.interaction, mockContext);
    assert.deepEqual(list.editReplyCalls[0], {
      content: '**Members of Project One:**\n- <@user-2> (WRITER)',
      allowedMentions: { users: [] },
    });

    listMembersImpl = async () => [];
    const emptyList = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'list',
        strings: { project_id: 'project-1' },
      },
    });
    await handleProjectCommand(emptyList.interaction, mockContext);
    assert.match(replyText(emptyList.editReplyCalls[0]), /has no members/);
  });

  it('handles missing project, ForbiddenError, NotFoundError, unexpected errors, and unknown subcommands', async () => {
    const targetUser = createMockUser({ id: 'user-2' }).user;

    getProjectImpl = async () => null;
    const missing = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'list',
        strings: { project_id: 'missing-1' },
      },
    });
    await handleProjectCommand(missing.interaction, mockContext);
    assert.match(replyText(missing.editReplyCalls[0]), /Project not found/);

    getProjectImpl = async () => ({
      id: 'project-1',
      name: 'Project One',
      ownerId: 'owner-1',
      createdAt: new Date(),
    });
    addMemberImpl = async () => {
      throw new ForbiddenError('forbidden');
    };
    const forbidden = createMockChatInputInteraction({
      userId: 'stranger',
      options: {
        subcommandGroup: 'member',
        subcommand: 'add',
        strings: { project_id: 'project-1' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(forbidden.interaction, mockContext);
    assert.match(replyText(forbidden.editReplyCalls[0]), /must be the project owner/);

    addMemberImpl = async () => {
      throw new NotFoundError('missing');
    };
    const notFound = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'add',
        strings: { project_id: 'project-1' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(notFound.interaction, mockContext);
    assert.match(replyText(notFound.editReplyCalls[0]), /Project not found/);

    addMemberImpl = async () => {
      throw new Error('DB boom');
    };
    const boom = createMockChatInputInteraction({
      userId: 'owner-1',
      options: {
        subcommandGroup: 'member',
        subcommand: 'add',
        strings: { project_id: 'project-1' },
        users: { user: targetUser },
      },
    });
    await handleProjectCommand(boom.interaction, mockContext);
    assert.match(replyText(boom.editReplyCalls[0]), /error occurred while adding/);

    const unknownSub = createMockChatInputInteraction({
      userId: 'owner-1',
      options: { subcommandGroup: 'member', subcommand: 'bogus' },
    });
    await handleProjectCommand(unknownSub.interaction, mockContext);
    assert.match(replyText(unknownSub.replyCalls[0]), /Unknown project member subcommand/);

    const unknownGroup = createMockChatInputInteraction({
      userId: 'owner-1',
      options: { subcommandGroup: 'other', subcommand: 'add' },
    });
    await handleProjectCommand(unknownGroup.interaction, mockContext);
    assert.match(replyText(unknownGroup.replyCalls[0]), /Unknown subcommand group/);
  });
});
