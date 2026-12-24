import { pathToFileURL } from 'node:url';
import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../apps/purrmission-bot/src/config/env.js';
import { decryptValue, encryptValue } from '../apps/purrmission-bot/src/infra/crypto.js';
import { getPrismaClient } from '../apps/purrmission-bot/src/infra/prismaClient.js';
import { logger } from '../apps/purrmission-bot/src/logging/logger.js';
import { backupDatabase } from './backup-db.js';

const HEX_REGEX = /^[0-9a-fA-F]{64}$/;

export interface RotateConfig {
  dryRun: boolean;
  batchSize: number;
  oldKey: Buffer;
  newKey: Buffer;
}

export interface RotateSummary {
  model: string;
  field: string;
  scanned: number;
  updated: number;
  verified: number;
  failed: number;
}

// Minimal args parser
function parseArgs(): RotateConfig {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');

  // Parse batch size
  const batchIndex = args.indexOf('--batch-size');
  let batchSize = 100;
  if (batchIndex !== -1) {
    const val = args[batchIndex + 1];
    if (!val || val.startsWith('--')) {
      throw new Error('Missing or invalid value for --batch-size');
    }
    batchSize = parseInt(val, 10);
    if (isNaN(batchSize) || batchSize <= 0) {
      throw new Error('Invalid value for --batch-size. Must be a positive number.');
    }
  }

  // Determine keys
  // Priority: Command line args > Env vars > Current Env (for old key only)

  // Old Key
  let oldKeyHex = process.env.ENCRYPTION_KEY_OLD;
  const fromKeyIndex = args.indexOf('--from-key');
  if (fromKeyIndex !== -1) {
    const val = args[fromKeyIndex + 1];
    if (!val || val.startsWith('--')) {
      throw new Error('Missing or invalid value for --from-key');
    }
    oldKeyHex = val;
  }

  // If no old key specified, assume simple re-encryption with CURRENT key
  if (!oldKeyHex && env.ENCRYPTION_KEY) {
    logger.info('ℹ️ No old key specified, using current ENCRYPTION_KEY as old key.');
    oldKeyHex = env.ENCRYPTION_KEY;
  }

  // New Key
  let newKeyHex = process.env.ENCRYPTION_KEY_NEW;
  const toKeyIndex = args.indexOf('--to-key');
  if (toKeyIndex !== -1) {
    const val = args[toKeyIndex + 1];
    if (!val || val.startsWith('--')) {
      throw new Error('Missing or invalid value for --to-key');
    }
    newKeyHex = val;
  }

  if (!newKeyHex) {
    logger.info('ℹ️ No new key specified, using current ENCRYPTION_KEY as new key.');
    newKeyHex = env.ENCRYPTION_KEY;
  }

  if (!oldKeyHex || !HEX_REGEX.test(oldKeyHex)) {
    throw new Error(
      'Old Key must be a valid 32-byte hex string. Provide via --from-key or ENCRYPTION_KEY_OLD.'
    );
  }
  if (!newKeyHex || !HEX_REGEX.test(newKeyHex)) {
    throw new Error(
      'New Key must be a valid 32-byte hex string. Provide via --to-key or ENCRYPTION_KEY_NEW.'
    );
  }

  return {
    dryRun,
    batchSize,
    oldKey: Buffer.from(oldKeyHex, 'hex'),
    newKey: Buffer.from(newKeyHex, 'hex'),
  };
}

interface ModelDelegate {
  count(): Promise<number>;
  findMany(args: {
    take: number;
    skip: number;
    orderBy: { id: 'asc' };
  }): Promise<Record<string, unknown>[]>;
  update(args: {
    where: { id: string };
    data: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
  findUnique(args: { where: { id: string } }): Promise<Record<string, unknown> | null>;
}

export class RotationRollbackError extends Error {
  constructor(
    message: string,
    public readonly summaries: RotateSummary[]
  ) {
    super(message);
    this.name = new.target.name;
  }
}

async function rotateEncryptedModel(
  modelDelegate: ModelDelegate,
  modelName: string,
  encryptedFieldName: string,
  displayFieldName: string,
  config: RotateConfig
): Promise<RotateSummary> {
  logger.info(`🔄 Processing ${modelName}.${encryptedFieldName}...`);
  const total = await modelDelegate.count();
  let processed = 0;
  let updated = 0;
  let verified = 0;
  let failed = 0;

  for (let i = 0; i < total; i += config.batchSize) {
    const batch = await modelDelegate.findMany({
      take: config.batchSize,
      skip: i,
      orderBy: { id: 'asc' },
    });

    for (const item of batch) {
      try {
        const rawValue = item[encryptedFieldName];
        const ciphertext = typeof rawValue === 'string' ? rawValue : undefined;
        if (!ciphertext) {
          processed++;
          continue;
        }

        let plaintext: string;
        try {
          plaintext = decryptValue(ciphertext, config.oldKey);
        } catch (err) {
          // Refined plaintext detection:
          // 1. Doesn't look like v1 format (v1:iv:tag:data)
          // 2. Or is explicitly an otpauth URI (which has colons but is plaintext)
          const looksLikeV1 = ciphertext.startsWith('v1:') && ciphertext.split(':').length === 4;
          const isExplicitPlaintext = ciphertext.startsWith('otpauth://');

          if (!looksLikeV1 || isExplicitPlaintext) {
            logger.warn(
              `⚠️  Found likely unencrypted data for ${modelName}.${encryptedFieldName} ${item.id} (${String(item[displayFieldName])}). Encrypting now.`
            );
            plaintext = ciphertext;
          } else {
            throw err;
          }
        }

        // Always re-encrypt to ensure latest format (v1) and target key
        const newCiphertext = encryptValue(plaintext, config.newKey);

        if (newCiphertext !== ciphertext) {
          updated++;
          if (!config.dryRun) {
            await modelDelegate.update({
              where: { id: String(item.id) },
              data: { [encryptedFieldName]: newCiphertext },
            });

            // Verification
            const check = await modelDelegate.findUnique({ where: { id: String(item.id) } });
            const checkedValue = check?.[encryptedFieldName];
            if (
              typeof checkedValue === 'string' &&
              decryptValue(checkedValue, config.newKey) === plaintext
            ) {
              verified++;
            } else {
              logger.error(
                `❌ Verification failed for ${modelName}.${encryptedFieldName} ${item.id}`
              );
              failed++;
            }
          }
        } else {
          // Already in sync
          verified++;
        }
      } catch (err) {
        logger.error(`❌ Failed to process ${modelName}.${encryptedFieldName} ${item.id}: ${err}`);
        failed++;
      }
      processed++;
    }
  }

  logger.info(
    `✅ ${modelName}.${encryptedFieldName}: Scanned ${processed}, Updated ${updated}, Verified ${verified}, Failed ${failed}`
  );
  return {
    model: modelName,
    field: encryptedFieldName,
    scanned: processed,
    updated,
    verified,
    failed,
  };
}

async function runRotationTargets(
  client: Pick<PrismaClient, 'tOTPAccount' | 'resourceField'> | Prisma.TransactionClient,
  config: RotateConfig
): Promise<RotateSummary[]> {
  const summaries: RotateSummary[] = [];

  // 1. Rotate TOTP Account secrets
  summaries.push(
    await rotateEncryptedModel(
      client.tOTPAccount as unknown as ModelDelegate,
      'TOTPAccount',
      'secret',
      'accountName',
      config
    )
  );

  // 2. Rotate TOTP Account backup/recovery keys
  summaries.push(
    await rotateEncryptedModel(
      client.tOTPAccount as unknown as ModelDelegate,
      'TOTPAccount',
      'backupKey',
      'accountName',
      config
    )
  );

  // 3. Rotate Resource Fields
  summaries.push(
    await rotateEncryptedModel(
      client.resourceField as unknown as ModelDelegate,
      'ResourceField',
      'value',
      'name',
      config
    )
  );

  return summaries;
}

export async function rotateAllEncryptedFields(
  prisma: PrismaClient,
  config: RotateConfig
): Promise<RotateSummary[]> {
  if (config.dryRun) {
    const summaries = await runRotationTargets(prisma, config);
    const totalFailures = summaries.reduce((sum, s) => sum + s.failed, 0);
    if (totalFailures > 0) {
      throw new RotationRollbackError(
        `Dry-run rotation encountered ${totalFailures} failure(s).`,
        summaries
      );
    }
    return summaries;
  }

  return prisma.$transaction(
    async (tx) => {
      const summaries = await runRotationTargets(tx, config);
      const totalFailures = summaries.reduce((sum, s) => sum + s.failed, 0);
      if (totalFailures > 0) {
        throw new RotationRollbackError(
          `Rotation encountered ${totalFailures} failure(s); transaction rolled back.`,
          summaries
        );
      }
      return summaries;
    },
    { maxWait: 10_000, timeout: 600_000 }
  );
}

async function main() {
  try {
    const config = parseArgs();

    logger.info('🔐 Starting Key Rotation / Re-encryption');
    logger.info(`Dry Run: ${config.dryRun}`);
    logger.info(`Batch Size: ${config.batchSize}`);

    if (config.oldKey.equals(config.newKey)) {
      logger.info(
        'ℹ️ Old Key matches New Key. This operation will update ciphertext formats to v1.'
      );
    } else {
      logger.info('⚠️ ROTATING KEYS: Old and New keys are different.');
    }

    if (!config.dryRun) {
      await backupDatabase([config.oldKey, config.newKey]);
    }

    const prisma = getPrismaClient();
    await rotateAllEncryptedFields(prisma, config);

    logger.info('✨ Rotation completed successfully.');
  } catch (error) {
    logger.error('Fatal Rotation Error:', error);
    process.exit(1);
  }
}

// Allow running directly (handles relative paths and symlinks cleanly)
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
