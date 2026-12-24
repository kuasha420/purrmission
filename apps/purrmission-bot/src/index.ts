/**
 * Purrmission Bot - Main Entry Point
 */

import { env } from './config/env.js';
import { logger } from './logging/logger.js';
import {
  PrismaTOTPRepository,
  PrismaResourceRepository,
  PrismaAuditRepository,
  PrismaGuardianRepository,
  PrismaApprovalRequestRepository,
  PrismaResourceFieldRepository,
  PrismaAuthRepository,
  PrismaProjectRepository,
  PrismaOutboxRepository,
  PrismaCredentialRepository,
  PrismaApprovalGrantRepository,
  PrismaCallbackDestinationRepository,
  PrismaWebSessionRepository,
} from './domain/repositories.js';
import { createServices } from './domain/services.js';
import { OutboxWorker } from './domain/outbox_worker.js';
import { createDiscordClient } from './discord/client.js';
import { startHttpServer } from './http/server.js';
import { getPrismaClient } from './infra/prismaClient.js';
import { validateEncryptionConfig } from './infra/crypto.js';
import { rateLimiter } from './infra/rateLimit.js';
import { KeyManager } from './domain/crypto.js';
import { StatusService } from './domain/status.js';
import { loadAuditSecurityConfig } from './config/auditSecurity.js';
import { loadWebAuthConfig } from './config/webAuth.js';

/**
 * Main application bootstrap.
 */
async function main(): Promise<void> {
  logger.info('🐱 Starting Purrmission Bot...');

  try {
    validateEncryptionConfig();
    KeyManager.getActiveKeyId('startup-validation');
    loadAuditSecurityConfig();
    const webAuthConfig = loadWebAuthConfig();
    logger.info(
      webAuthConfig
        ? '✅ Encryption and web OAuth configuration validated'
        : '✅ Encryption configuration validated (web OAuth disabled)'
    );
  } catch (error) {
    logger.error('❌ Critical security failure:', error);
    process.exit(1);
  }

  logger.info('Initializing repositories...');

  // Wire up Prisma for production persistence
  const prisma = getPrismaClient();

  const repositories = {
    transaction: <T>(
      callback: (tx: import('@prisma/client').Prisma.TransactionClient) => Promise<T>
    ) => prisma.$transaction(callback),
    resources: new PrismaResourceRepository(prisma),
    guardians: new PrismaGuardianRepository(prisma),
    approvalRequests: new PrismaApprovalRequestRepository(prisma),
    totp: new PrismaTOTPRepository(prisma),
    resourceFields: new PrismaResourceFieldRepository(prisma),
    audit: new PrismaAuditRepository(prisma),
    auth: new PrismaAuthRepository(prisma),
    projects: new PrismaProjectRepository(prisma),
    outbox: new PrismaOutboxRepository(prisma),
    credentials: new PrismaCredentialRepository(prisma),
    approvalGrants: new PrismaApprovalGrantRepository(prisma),
    callbackDestinations: new PrismaCallbackDestinationRepository(prisma),
    webSessions: new PrismaWebSessionRepository(prisma),
  };

  logger.info('Initializing services...');
  const services = createServices({ repositories });

  logger.info('Creating Discord client...');
  const discordClient = createDiscordClient({ services, repositories });

  logger.info('Logging in to Discord...');
  await discordClient.login(env.DISCORD_BOT_TOKEN);

  // Wait for client to be ready
  await new Promise<void>((resolve) => {
    if (discordClient.isReady()) {
      resolve();
    } else {
      discordClient.once('ready', () => resolve());
    }
  });

  logger.info('Starting HTTP server...');
  const httpServer = await startHttpServer(env.APP_PORT, {
    services,
    discordClient,
  });

  logger.info('Starting Outbox event worker...');
  const outboxWorker = new OutboxWorker(repositories, services.audit, discordClient);
  outboxWorker.start();

  // Announce online status
  const statusService = new StatusService();
  // Don't await this to avoid blocking startup if Discord API is slow
  statusService.sendOnlineAnnouncement(discordClient).catch((err) => {
    logger.error('Failed to send ready announcement', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  });

  // Start periodic cleanup tasks (every 15 minutes)
  const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
  const runCleanup = async () => {
    try {
      const expiredRequestsCount = await services.approval.cleanupExpiredRequests();
      const expiredSessionsCount = await services.auth.cleanupExpiredSessions();
      const prunedWebAuth = await services.webAuth.cleanupExpired();
      const prunedConsents = await repositories.totp.pruneExpiredConsents();
      const prunedGrants = await repositories.approvalGrants.pruneStaleGrants();
      const prunedOutboxEvents = await repositories.outbox.pruneTerminalEvents();
      const auditMaintenance = await services.audit.runMaintenance();
      if (
        expiredRequestsCount > 0 ||
        expiredSessionsCount > 0 ||
        prunedWebAuth.attempts > 0 ||
        prunedWebAuth.sessions > 0 ||
        prunedConsents.linkConsents > 0 ||
        prunedConsents.delegationConsents > 0 ||
        prunedGrants > 0 ||
        prunedOutboxEvents > 0 ||
        auditMaintenance.checkpointed ||
        auditMaintenance.deleted > 0
      ) {
        logger.info('Periodic cleanup executed', {
          expiredRequests: expiredRequestsCount,
          expiredSessions: expiredSessionsCount,
          prunedWebOAuthAttempts: prunedWebAuth.attempts,
          prunedWebSessions: prunedWebAuth.sessions,
          prunedTotpLinkConsents: prunedConsents.linkConsents,
          prunedTotpDelegationConsents: prunedConsents.delegationConsents,
          prunedApprovalGrants: prunedGrants,
          prunedOutboxEvents,
          auditCheckpointed: auditMaintenance.checkpointed,
          auditDeleted: auditMaintenance.deleted,
        });
      }
    } catch (error) {
      logger.error('Failed to run periodic cleanup', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // Run immediately on startup
  runCleanup().catch((error) => {
    logger.error('Failed to run initial cleanup', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  const cleanupInterval = setInterval(runCleanup, CLEANUP_INTERVAL_MS);
  cleanupInterval.unref();

  // Log startup summary
  logger.info('========================================');
  logger.info('🐱 Purrmission Bot is ready!');
  logger.info('========================================');
  logger.info(`Bot User: ${discordClient.user?.tag}`);
  logger.info(`Guild ID: ${env.DISCORD_GUILD_ID}`);
  logger.info(`HTTP Port: ${env.APP_PORT}`);
  logger.info(`API Endpoint: http://localhost:${env.APP_PORT}/api/requests`);
  logger.info('========================================');

  // Graceful shutdown handling
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully...`);

    clearInterval(cleanupInterval);

    // Announce offline before closing Discord client
    try {
      await statusService.sendOfflineAnnouncement(discordClient, signal);
    } catch (err) {
      logger.warn('Failed to send offline announcement during shutdown', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }

    try {
      outboxWorker.stop();
      logger.info('Outbox worker stopped');
    } catch (error) {
      logger.error('Error stopping outbox worker during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      await httpServer.close();
      logger.info('HTTP server closed');
    } catch (error) {
      logger.error('Error closing HTTP server during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      rateLimiter.stop();
    } catch (error) {
      logger.error('Error stopping rate limiter during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      discordClient.destroy();
      logger.info('Discord client disconnected');
    } catch (error) {
      logger.error('Error disconnecting Discord client during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      await prisma.$disconnect();
      logger.info('Prisma client disconnected');
    } catch (error) {
      logger.error('Error disconnecting Prisma client during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Run the application
main().catch((error) => {
  logger.error('Fatal error during startup', {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(1);
});
