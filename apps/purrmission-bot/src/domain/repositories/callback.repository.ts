import { type PrismaClient, Prisma } from '@prisma/client';
import type {
  CallbackDestination,
  CreateCallbackDestinationInput,
  CallbackDestinationStatus,
  CallbackDestinationMetadataProjection,
} from '../models.js';

export interface CallbackDestinationRepository {
  create(
    input: CreateCallbackDestinationInput,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination>;
  findById(id: string, tx?: Prisma.TransactionClient): Promise<CallbackDestination | null>;
  findByResourceId(
    resourceId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]>;
  findByProjectId(
    projectId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]>;
  findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection[]>;
  findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection | null>;
  updateStatus(
    id: string,
    status: CallbackDestinationStatus,
    verifiedAt?: Date | null,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  updateVerificationChallenge(
    id: string,
    verificationToken: string,
    verificationChallengeExpiresAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  rotateSecret(
    id: string,
    keyId: string,
    encryptedSecret: string,
    tx?: Prisma.TransactionClient
  ): Promise<void>;
  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;
}

export class PrismaCallbackDestinationRepository implements CallbackDestinationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    input: CreateCallbackDestinationInput,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination> {
    const client = tx || this.prisma;
    const row = await client.callbackDestination.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        resourceId: input.resourceId,
        projectId: input.projectId ?? null,
        name: input.name ?? null,
        url: input.url,
        status: input.status ?? 'PENDING_VERIFICATION',
        keyId: input.keyId,
        encryptedSecret: input.encryptedSecret,
        verificationToken: input.verificationToken ?? null,
        verificationChallengeExpiresAt: input.verificationChallengeExpiresAt ?? null,
      },
    });
    return this.mapRow(row);
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<CallbackDestination | null> {
    const client = tx || this.prisma;
    const row = await client.callbackDestination.findUnique({
      where: { id },
    });
    return row ? this.mapRow(row) : null;
  }

  async findByResourceId(
    resourceId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: {
        resourceId,
        ...(status ? { status } : {}),
      },
    });
    return rows.map((r) => this.mapRow(r));
  }

  async findByProjectId(
    projectId: string,
    status?: CallbackDestinationStatus,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestination[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: {
        projectId,
        ...(status ? { status } : {}),
      },
    });
    return rows.map((r) => this.mapRow(r));
  }

  async findMetadataByResourceId(
    resourceId: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection[]> {
    const client = tx || this.prisma;
    const rows = await client.callbackDestination.findMany({
      where: { resourceId },
      select: {
        id: true,
        resourceId: true,
        projectId: true,
        name: true,
        url: true,
        status: true,
        verifiedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      resourceId: r.resourceId,
      projectId: r.projectId,
      name: r.name,
      url: r.url,
      status: r.status as CallbackDestinationStatus,
      verifiedAt: r.verifiedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async findMetadataById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<CallbackDestinationMetadataProjection | null> {
    const client = tx || this.prisma;
    const r = await client.callbackDestination.findUnique({
      where: { id },
      select: {
        id: true,
        resourceId: true,
        projectId: true,
        name: true,
        url: true,
        status: true,
        verifiedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!r) return null;
    return {
      id: r.id,
      resourceId: r.resourceId,
      projectId: r.projectId,
      name: r.name,
      url: r.url,
      status: r.status as CallbackDestinationStatus,
      verifiedAt: r.verifiedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async updateStatus(
    id: string,
    status: CallbackDestinationStatus,
    verifiedAt?: Date | null,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        status,
        ...(verifiedAt !== undefined ? { verifiedAt } : {}),
        ...(status !== 'PENDING_VERIFICATION'
          ? { verificationToken: null, verificationChallengeExpiresAt: null }
          : {}),
      },
    });
  }

  async updateVerificationChallenge(
    id: string,
    verificationToken: string,
    verificationChallengeExpiresAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        verificationToken,
        verificationChallengeExpiresAt,
      },
    });
  }

  async rotateSecret(
    id: string,
    keyId: string,
    encryptedSecret: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.update({
      where: { id },
      data: {
        keyId,
        encryptedSecret,
      },
    });
  }

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx || this.prisma;
    await client.callbackDestination.delete({
      where: { id },
    });
  }

  private mapRow(row: {
    id: string;
    resourceId: string;
    projectId: string | null;
    name: string | null;
    url: string;
    status: string;
    keyId: string;
    encryptedSecret: string;
    verificationToken: string | null;
    verificationChallengeExpiresAt: Date | null;
    verifiedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): CallbackDestination {
    return {
      id: row.id,
      resourceId: row.resourceId,
      projectId: row.projectId,
      name: row.name,
      url: row.url,
      status: row.status as CallbackDestinationStatus,
      keyId: row.keyId,
      encryptedSecret: row.encryptedSecret,
      verificationToken: row.verificationToken,
      verificationChallengeExpiresAt: row.verificationChallengeExpiresAt,
      verifiedAt: row.verifiedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
