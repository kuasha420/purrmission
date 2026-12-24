import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { AddGuardianInput, Guardian, GuardianRole } from '../models.js';

/**
 * Repository for managing Guardian entities.
 */
export interface GuardianRepository {
  /**
   * Add a new guardian to a resource.
   */
  add(guardian: AddGuardianInput, tx?: Prisma.TransactionClient): Promise<Guardian>;

  /**
   * Find all guardians for a specific resource.
   */
  findByResourceId(resourceId: string): Promise<Guardian[]>;

  /**
   * List all guardians for a specific resource (alias for findByResourceId).
   */
  list(resourceId: string): Promise<Guardian[]>;

  /**
   * Find a specific guardian by resource and Discord user ID.
   */
  findByResourceAndUser(resourceId: string, discordUserId: string): Promise<Guardian | null>;

  /**
   * Find all guardianships for a specific user.
   */
  findByUserId(discordUserId: string): Promise<Guardian[]>;

  /**
   * Remove a guardian from a resource.
   */
  remove(resourceId: string, discordUserId: string, tx?: Prisma.TransactionClient): Promise<void>;

  /**
   * Remove stale OWNER mirror rows (and optional redundant row for a new canonical project owner)
   * on a project-linked resource, rotating its policy/resource version.
   */
  reconcileLinkedOwnerMirrors(
    resourceId: string,
    newOwnerId: string,
    tx?: Prisma.TransactionClient
  ): Promise<number>;
}

/**
 * Prisma implementation of GuardianRepository.
 */
export class PrismaGuardianRepository implements GuardianRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async add(input: AddGuardianInput, tx?: Prisma.TransactionClient): Promise<Guardian> {
    const client = tx || this.prisma;
    const created = await client.guardian.create({
      data: {
        id: input.id,
        resourceId: input.resourceId,
        discordUserId: input.discordUserId,
        role: input.role,
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: input.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(created);
  }

  async findByResourceId(resourceId: string): Promise<Guardian[]> {
    const rows = await this.prisma.guardian.findMany({
      where: { resourceId },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async list(resourceId: string): Promise<Guardian[]> {
    return this.findByResourceId(resourceId);
  }

  async findByResourceAndUser(resourceId: string, discordUserId: string): Promise<Guardian | null> {
    const row = await this.prisma.guardian.findFirst({
      where: {
        resourceId,
        discordUserId,
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByUserId(discordUserId: string): Promise<Guardian[]> {
    const rows = await this.prisma.guardian.findMany({
      where: { discordUserId },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async remove(
    resourceId: string,
    discordUserId: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    // Using deleteMany is safe and idempotent-ish (won't fail if not found).
    await client.guardian.deleteMany({
      where: {
        resourceId,
        discordUserId,
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: resourceId },
      data: { version: randomUUID() },
    });
  }

  async reconcileLinkedOwnerMirrors(
    resourceId: string,
    newOwnerId: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || this.prisma;
    const deleted = await client.guardian.deleteMany({
      where: {
        resourceId,
        OR: [{ role: 'OWNER' }, { discordUserId: newOwnerId }],
      },
    });
    await client.resource.update({
      where: { id: resourceId },
      data: { version: randomUUID() },
    });
    return deleted.count;
  }

  private mapPrismaToDomain(row: {
    id: string;
    resourceId: string;
    discordUserId: string;
    role: string; // Prisma returns string for enums by default unless typed
    createdAt: Date;
  }): Guardian {
    return {
      id: row.id,
      resourceId: row.resourceId,
      discordUserId: row.discordUserId,
      role: row.role as GuardianRole,
      createdAt: row.createdAt,
    };
  }
}
