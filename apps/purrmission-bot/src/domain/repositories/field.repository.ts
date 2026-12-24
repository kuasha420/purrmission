import { type PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { decryptValue, encryptValue } from '../../infra/crypto.js';
import type { CreateResourceFieldInput, ResourceField, ResourceFieldMetadata } from '../models.js';

/**
 * Repository for managing ResourceField entities.
 * Values are encrypted at rest using AES-256-GCM.
 */
export interface ResourceFieldRepository {
  /**
   * Create a new field for a resource.
   * The value will be encrypted before storage.
   */
  create(input: CreateResourceFieldInput, tx?: Prisma.TransactionClient): Promise<ResourceField>;

  /**
   * Find a field by its ID.
   */
  findById(id: string): Promise<ResourceField | null>;

  /**
   * Find all fields for a resource.
   */
  findByResourceId(resourceId: string): Promise<ResourceField[]>;

  /**
   * Find a field by resource ID and name.
   */
  findByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField | null>;

  /**
   * Update a field's value.
   * The value will be encrypted before storage.
   */
  update(id: string, value: string, tx?: Prisma.TransactionClient): Promise<ResourceField>;

  /**
   * Delete a field by ID.
   */
  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;

  findMetadataByResourceId(resourceId: string): Promise<ResourceFieldMetadata[]>;
  findMetadataByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceFieldMetadata | null>;
}

/**
 * Prisma implementation of ResourceFieldRepository.
 * Encrypts values at rest using AES-256-GCM.
 */
export class PrismaResourceFieldRepository implements ResourceFieldRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async create(
    input: CreateResourceFieldInput,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField> {
    const client = tx || this.prisma;
    const encryptedValue = encryptValue(input.value);
    const created = await client.resourceField.create({
      data: {
        resourceId: input.resourceId,
        name: input.name,
        value: encryptedValue,
        version: randomUUID(),
      },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: input.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(created);
  }

  async findById(id: string): Promise<ResourceField | null> {
    const row = await this.prisma.resourceField.findUnique({
      where: { id },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async findByResourceId(resourceId: string): Promise<ResourceField[]> {
    const rows = await this.prisma.resourceField.findMany({
      where: { resourceId },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => this.mapPrismaToDomain(row));
  }

  async findByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceField | null> {
    const client = tx || this.prisma;
    const row = await client.resourceField.findUnique({
      where: {
        resourceId_name: {
          resourceId,
          name,
        },
      },
    });
    return row ? this.mapPrismaToDomain(row) : null;
  }

  async update(id: string, value: string, tx?: Prisma.TransactionClient): Promise<ResourceField> {
    const client = tx || this.prisma;
    const encryptedValue = encryptValue(value);
    const updated = await client.resourceField.update({
      where: { id },
      data: { value: encryptedValue, version: randomUUID() },
    });
    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: updated.resourceId },
      data: { version: randomUUID() },
    });
    return this.mapPrismaToDomain(updated);
  }

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    // Find record first
    const field = await client.resourceField.findUnique({
      where: { id },
    });
    if (!field) return;

    try {
      await client.resourceField.delete({
        where: { id },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2025') {
        return; // Already deleted
      }
      throw e;
    }

    // Rotate version on parent Resource
    await client.resource.update({
      where: { id: field.resourceId },
      data: { version: randomUUID() },
    });
  }

  async findMetadataByResourceId(resourceId: string): Promise<ResourceFieldMetadata[]> {
    const rows = await this.prisma.resourceField.findMany({
      where: { resourceId },
      select: {
        id: true,
        resourceId: true,
        name: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { name: 'asc' },
    });
    return rows;
  }

  async findMetadataByResourceAndName(
    resourceId: string,
    name: string,
    tx?: Prisma.TransactionClient
  ): Promise<ResourceFieldMetadata | null> {
    const client = tx || this.prisma;
    const row = await client.resourceField.findUnique({
      where: {
        resourceId_name: {
          resourceId,
          name,
        },
      },
      select: {
        id: true,
        resourceId: true,
        name: true,
        version: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return row;
  }

  private mapPrismaToDomain(row: {
    id: string;
    resourceId: string;
    name: string;
    value: string;
    version: string;
    createdAt: Date;
    updatedAt: Date;
  }): ResourceField {
    let decryptedValue: string;
    try {
      decryptedValue = decryptValue(row.value);
    } catch (error) {
      // Re-throw with context about which field failed to decrypt
      throw new Error(
        `Failed to decrypt field '${row.name}' (id: ${row.id}) on resource '${row.resourceId}': ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return {
      id: row.id,
      resourceId: row.resourceId,
      name: row.name,
      value: decryptedValue,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
