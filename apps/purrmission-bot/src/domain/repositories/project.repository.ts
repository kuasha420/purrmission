import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DuplicateError } from '../errors.js';
import type {
  CreateEnvironmentInput,
  CreateProjectInput,
  CreateProjectMemberInput,
  Environment,
  Project,
  ProjectMember,
  ProjectMemberRole,
} from '../models.js';

export interface ProjectRepository {
  createProject(input: CreateProjectInput, tx?: Prisma.TransactionClient): Promise<Project>;
  updateProject(
    id: string,
    data: { name?: string; description?: string | null },
    tx?: Prisma.TransactionClient
  ): Promise<Project>;
  deleteProject(id: string, tx?: Prisma.TransactionClient): Promise<void>;
  transferProject(id: string, newOwnerId: string, tx?: Prisma.TransactionClient): Promise<Project>;
  findById(id: string): Promise<Project | null>;
  listProjectsByOwner(ownerId: string): Promise<Project[]>;

  createEnvironment(
    input: CreateEnvironmentInput,
    tx?: Prisma.TransactionClient
  ): Promise<Environment>;
  updateEnvironment(
    projectId: string,
    envId: string,
    data: { name?: string; slug?: string },
    tx?: Prisma.TransactionClient
  ): Promise<Environment>;
  deleteEnvironment(projectId: string, envId: string, tx?: Prisma.TransactionClient): Promise<void>;
  listEnvironments(projectId: string, tx?: Prisma.TransactionClient): Promise<Environment[]>;
  findEnvironment(projectId: string, slug: string): Promise<Environment | null>;
  getEnvironmentById(projectId: string, envId: string): Promise<Environment | null>;
  findEnvironmentByResourceId(resourceId: string): Promise<Environment | null>;

  addMember(input: CreateProjectMemberInput, tx?: Prisma.TransactionClient): Promise<ProjectMember>;
  updateMemberRole(
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
    tx?: Prisma.TransactionClient
  ): Promise<ProjectMember | null>;
  removeMember(projectId: string, userId: string, tx?: Prisma.TransactionClient): Promise<void>;
  getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null>;
  listMembers(projectId: string): Promise<ProjectMember[]>;
  listMembershipsByUser(userId: string): Promise<ProjectMember[]>;
}

/**
 * Prisma implementation of ProjectRepository.
 */
export class PrismaProjectRepository implements ProjectRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async createProject(input: CreateProjectInput, tx?: Prisma.TransactionClient): Promise<Project> {
    const client = tx || this.prisma;
    const project = await client.project.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        ownerId: input.ownerId,
        policyVersion: randomUUID(),
      },
    });
    return {
      ...project,
      description: project.description ?? null,
      policyVersion: project.policyVersion,
    };
  }

  async updateProject(
    id: string,
    data: { name?: string; description?: string | null },
    tx?: Prisma.TransactionClient
  ): Promise<Project> {
    const client = tx || this.prisma;
    const project = await client.project.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
      },
    });
    return {
      ...project,
      description: project.description ?? null,
      policyVersion: project.policyVersion,
    };
  }

  async deleteProject(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    try {
      await client.project.delete({ where: { id } });
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2025'
      ) {
        return;
      }
      throw error;
    }
  }

  async transferProject(
    id: string,
    newOwnerId: string,
    tx?: Prisma.TransactionClient
  ): Promise<Project> {
    const client = tx || this.prisma;
    // Remove any existing member row for the new owner since ownership is canonical.
    await client.projectMember.deleteMany({
      where: { projectId: id, userId: newOwnerId },
    });
    const project = await client.project.update({
      where: { id },
      data: {
        ownerId: newOwnerId,
        policyVersion: randomUUID(),
      },
    });
    return {
      ...project,
      description: project.description ?? null,
      policyVersion: project.policyVersion,
    };
  }

  async findById(id: string): Promise<Project | null> {
    const row = await this.prisma.project.findUnique({ where: { id } });
    if (!row) return null;
    return {
      ...row,
      description: row.description ?? null,
      policyVersion: row.policyVersion,
    };
  }

  async listProjectsByOwner(ownerId: string): Promise<Project[]> {
    const rows = await this.prisma.project.findMany({
      where: { ownerId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => ({
      ...row,
      description: row.description ?? null,
      policyVersion: row.policyVersion,
    }));
  }

  async createEnvironment(
    input: CreateEnvironmentInput,
    tx?: Prisma.TransactionClient
  ): Promise<Environment> {
    try {
      const client = tx || this.prisma;
      const env = await client.environment.create({
        data: {
          name: input.name,
          slug: input.slug,
          projectId: input.projectId,
          resourceId: input.resourceId,
        },
      });
      return {
        ...env,
        resourceId: env.resourceId ?? undefined,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        throw new DuplicateError(
          `Environment with slug "${input.slug}" already exists in this project.`
        );
      }
      throw error;
    }
  }

  async updateEnvironment(
    projectId: string,
    envId: string,
    data: { name?: string; slug?: string },
    tx?: Prisma.TransactionClient
  ): Promise<Environment> {
    const client = tx || this.prisma;
    try {
      const existing = await client.environment.findFirst({
        where: { id: envId, projectId },
      });
      if (!existing) {
        throw new Error(`Environment not found: ${envId}`);
      }
      const env = await client.environment.update({
        where: { id: envId },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.slug !== undefined ? { slug: data.slug } : {}),
        },
      });
      return {
        ...env,
        resourceId: env.resourceId ?? undefined,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        throw new DuplicateError(
          `Environment with slug "${data.slug ?? ''}" already exists in this project.`
        );
      }
      throw error;
    }
  }

  async deleteEnvironment(
    projectId: string,
    envId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.environment.deleteMany({
      where: { id: envId, projectId },
    });
  }

  async listEnvironments(projectId: string, tx?: Prisma.TransactionClient): Promise<Environment[]> {
    const client = tx || this.prisma;
    const rows = await client.environment.findMany({
      where: { projectId },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => ({
      ...row,
      resourceId: row.resourceId ?? undefined,
    }));
  }

  async findEnvironment(projectId: string, slug: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findUnique({
      where: {
        projectId_slug: { projectId, slug },
      },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async getEnvironmentById(projectId: string, envId: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findFirst({
      where: {
        projectId,
        id: envId,
      },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async addMember(
    input: CreateProjectMemberInput,
    tx?: Prisma.TransactionClient
  ): Promise<ProjectMember> {
    const client = tx || this.prisma;
    try {
      const member = await client.projectMember.create({
        data: {
          projectId: input.projectId,
          userId: input.userId,
          role: input.role ?? 'READER',
          addedBy: input.addedBy,
        },
      });
      // Rotate project policyVersion
      await client.project.update({
        where: { id: input.projectId },
        data: { policyVersion: randomUUID() },
      });
      return {
        ...member,
        role: member.role as ProjectMemberRole,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
      ) {
        // Already exists, try to update role? Or just throw duplicate.
        // For now, let's treat it as an update if they try to add again
        const member = await client.projectMember.update({
          where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          data: { role: input.role ?? 'READER' },
        });
        // Rotate project policyVersion
        await client.project.update({
          where: { id: input.projectId },
          data: { policyVersion: randomUUID() },
        });
        return { ...member, role: member.role as ProjectMemberRole };
      }
      throw error;
    }
  }

  async updateMemberRole(
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
    tx?: Prisma.TransactionClient
  ): Promise<ProjectMember | null> {
    const client = tx || this.prisma;
    try {
      const member = await client.projectMember.update({
        where: { projectId_userId: { projectId, userId } },
        data: { role },
      });
      await client.project.update({
        where: { id: projectId },
        data: { policyVersion: randomUUID() },
      });
      return {
        ...member,
        role: member.role as ProjectMemberRole,
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code: string }).code === 'P2025'
      ) {
        return null;
      }
      throw error;
    }
  }

  async removeMember(
    projectId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    try {
      await client.projectMember.delete({
        where: { projectId_userId: { projectId, userId } },
      });
      // Rotate project policyVersion
      await client.project.update({
        where: { id: projectId },
        data: { policyVersion: randomUUID() },
      });
    } catch (e: unknown) {
      if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2025')
        return; // Not found, ignore
      throw e;
    }
  }

  async getMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    const member = await this.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    });
    return member ? (member.role as ProjectMemberRole) : null;
  }

  async listMembers(projectId: string): Promise<ProjectMember[]> {
    const members = await this.prisma.projectMember.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
    });
    return members.map((m) => ({
      ...m,
      role: m.role as ProjectMemberRole,
    }));
  }

  async findEnvironmentByResourceId(resourceId: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findUnique({
      where: { resourceId },
    });
    if (!row) return null;
    return {
      ...row,
      resourceId: row.resourceId ?? undefined,
    };
  }

  async listMembershipsByUser(userId: string): Promise<ProjectMember[]> {
    const memberships = await this.prisma.projectMember.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return memberships.map((m) => ({
      ...m,
      role: m.role as ProjectMemberRole,
    }));
  }
}
