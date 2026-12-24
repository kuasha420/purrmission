import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs/promises';
import { getApiUrl } from '../config.js';
import { apiClient, buildApiUrl, isPawthyApiError } from '../api.js';
import { serializeSecrets } from '../format.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import {
  formatApiError,
  getKeysWhitelist,
  requireToken,
  resolveProjectAndEnv,
  resolveTargetFileAndFormat,
  runCommandAction,
  writeFileAtomic,
} from './shared.js';

export const pullCommand = new Command('pull')
  .description('Pull secrets from Purrmission to local secret file')
  .option(
    '-f, --file <path>',
    'Path to secret file (default: .env, secrets.json, secrets.yaml, or secrets.toml depending on format)'
  )
  .option('-F, --format <format>', 'Secret file format (env, json, yaml, toml)')
  .option('-E, --env <environment>', 'Environment variant (e.g. development, production)')
  .option('-p, --project-id <id>', 'Project ID')
  .option('-e, --env-id <id>', 'Environment ID')
  .option('-m, --merge', 'Merge with existing file instead of overwriting')
  .option('-k, --keys <list>', 'Comma-separated list of keys to pull')
  .option('-g, --grant <id>', 'Approval grant ID to redeem')
  .option('--grant-id <id>', 'Approval grant ID to redeem')
  .action(async (options) => {
    await runCommandAction(async () => {
      const token = requireToken();
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();

      const { projectId, envId, config } = await resolveProjectAndEnv(options);
      const { file, format, envPath } = resolveTargetFileAndFormat(options, pullCommand, {
        applyEnvSuffix: true,
      });

      // Whitelisting / selective keys sync (Issue #80)
      const keysWhitelist = getKeysWhitelist(options.keys, config);
      const keysArray = keysWhitelist ? Array.from(keysWhitelist) : undefined;
      const initialGrantId = options.grant || options.grantId;

      const revealUrl = buildApiUrl(apiUrl, [
        'api',
        'projects',
        projectId,
        'environments',
        envId,
        'secrets',
        'reveal',
      ]);

      try {
        console.log(chalk.dim('Fetching secrets from Purrmission...'));

        // 1. Reveal Secrets via POST reveal endpoint (PR #158 / #130)
        const revealBody: { keys?: string[]; grantId?: string; requestApproval?: boolean } = {};
        if (keysArray && keysArray.length > 0) {
          revealBody.keys = keysArray;
        }
        if (initialGrantId) {
          revealBody.grantId = initialGrantId;
        } else if (keysArray && keysArray.length > 0) {
          revealBody.requestApproval = true;
        }

        const res = await apiClient.post<{
          secrets?: Record<string, string>;
          status?: string;
          message?: string;
          requestId?: string;
        }>(revealUrl, revealBody, { token, correlation });

        let secrets: Record<string, string> = {};

        if (res.status === 202) {
          const requestId = res.data?.requestId;
          if (!requestId || typeof requestId !== 'string') {
            throw new PawthyCliError(
              'Received pending approval status without a valid request ID.',
              1
            );
          }

          console.log(`\n⏳ ${chalk.yellow('Access Pending Approval')}`);
          console.log(chalk.white(`Request ID: ${requestId}`));
          const rawInitial = Number(process.env.PAWTHY_POLL_INTERVAL_MS);
          const initialIntervalMs =
            Number.isFinite(rawInitial) && rawInitial > 0 ? Math.min(rawInitial, 60000) : 2000;
          const rawMax = Number(process.env.PAWTHY_POLL_MAX_INTERVAL_MS);
          const maxIntervalMs = Math.max(
            initialIntervalMs,
            Number.isFinite(rawMax) && rawMax > 0 ? Math.min(rawMax, 300000) : 10000
          );
          const rawTimeout = Number(process.env.PAWTHY_POLL_TIMEOUT_MS);
          const timeoutMs =
            Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 3600000) : 300000;

          let currentInterval = initialIntervalMs;
          const startTime = Date.now();
          let approvedGrantId: string | null = null;
          const requestStatusUrl = buildApiUrl(apiUrl, ['api', 'requests', requestId]);

          while (Date.now() - startTime < timeoutMs) {
            await new Promise((resolve) => setTimeout(resolve, currentInterval));

            try {
              const reqRes = await apiClient.get<{
                requestId: string;
                status: string;
                grantId?: string | null;
                resolvedBy?: string | null;
                resolvedAt?: string | null;
              }>(requestStatusUrl, { token, correlation });

              const reqData = reqRes.data;
              if (reqData.status === 'APPROVED' && reqData.grantId) {
                approvedGrantId = reqData.grantId;
                console.log(chalk.green('\n✅ Request approved! Retrieving secrets...'));
                break;
              }
              if (reqData.status === 'DENIED') {
                throw new PawthyCliError(
                  `\n❌ Access request ${requestId} was denied by a Guardian.`,
                  1
                );
              }
              if (reqData.status === 'EXPIRED' || reqData.status === 'CANCELLED') {
                throw new PawthyCliError(
                  `\n❌ Access request ${requestId} has ${reqData.status.toLowerCase()}.`,
                  1
                );
              }

              currentInterval = Math.min(currentInterval * 1.5, maxIntervalMs);
            } catch (pollError: unknown) {
              if (pollError instanceof PawthyCliError) {
                throw pollError;
              }
              if (isPawthyApiError(pollError)) {
                if (pollError.status === 401) {
                  throw new PawthyCliError(
                    '\nSession expired during polling. Please log in again.',
                    1,
                    { cause: pollError }
                  );
                }
                if (pollError.status === 403) {
                  throw new PawthyCliError(`\nAccess forbidden for request ${requestId}.`, 1, {
                    cause: pollError,
                  });
                }
                if (pollError.status === 404) {
                  throw new PawthyCliError(`\nRequest ${requestId} not found.`, 1, {
                    cause: pollError,
                  });
                }
                if (pollError.status === 429) {
                  const retryAfterSec = pollError.retryAfter ? Number(pollError.retryAfter) : NaN;
                  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                    currentInterval = Math.min(retryAfterSec * 1000, maxIntervalMs);
                  } else {
                    currentInterval = Math.min(currentInterval * 2, maxIntervalMs);
                  }
                  continue;
                }
              }
              currentInterval = Math.min(currentInterval * 1.5, maxIntervalMs);
            }
          }

          if (!approvedGrantId) {
            throw new PawthyCliError(
              `\nTimed out waiting for approval of request ${requestId}.`,
              1
            );
          }

          const finalRevealRes = await apiClient.post<{ secrets?: Record<string, string> }>(
            revealUrl,
            {
              ...(keysArray && keysArray.length > 0 ? { keys: keysArray } : {}),
              grantId: approvedGrantId,
            },
            { token, correlation }
          );
          secrets = finalRevealRes.data?.secrets || {};
        } else {
          secrets = res.data?.secrets || {};
        }

        if (keysWhitelist) {
          const ignoredKeys: string[] = [];
          const filteredSecrets: Record<string, string> = {};
          for (const [key, value] of Object.entries(secrets)) {
            if (keysWhitelist.has(key)) {
              filteredSecrets[key] = value;
            } else {
              ignoredKeys.push(key);
            }
          }
          secrets = filteredSecrets;
          if (ignoredKeys.length > 0) {
            console.log(
              chalk.yellow(`\n⚠️  Ignored remote keys not in whitelist: ${ignoredKeys.join(', ')}`)
            );
          }
        }

        if (Object.keys(secrets).length === 0) {
          console.log(chalk.yellow('No matching secrets found for this environment.'));
          return;
        }

        let content = '';
        let isMerged = false;

        // Whitelisting forces merge behavior to avoid deleting non-whitelisted local variables (Issue #80)
        const shouldMerge = options.merge || keysWhitelist !== null;

        if (shouldMerge) {
          try {
            const existingContent = await fs.readFile(envPath, 'utf-8');
            content = serializeSecrets(secrets, format, existingContent);
            isMerged = true;
          } catch (e: unknown) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw e;
            }
            // File doesn't exist, fallback to regular pull behavior
          }
        }

        if (!isMerged) {
          content = serializeSecrets(secrets, format);

          // Safety check if file already exists
          try {
            await fs.access(envPath);
            console.warn(chalk.yellow(`\n⚠️  File ${file} already exists.`));
            console.warn(chalk.yellow('Overwriting existing file...'));
          } catch {
            // File doesn't exist, proceed safe.
          }
        }

        // Write atomically with owner-only permissions (0o600) so secrets are never world-readable
        await writeFileAtomic(envPath, content, 0o600);

        console.log(
          chalk.green(`\n✅ Successfully pulled ${Object.keys(secrets).length} secrets to ${file}`)
        );
      } catch (error: unknown) {
        if (error instanceof PawthyCliError) {
          throw error;
        }
        const data = isPawthyApiError(error)
          ? (error.data as { approvalAvailable?: boolean; message?: string } | undefined)
          : undefined;
        const forbiddenMessage =
          data?.approvalAvailable && (!keysArray || keysArray.length === 0)
            ? 'Access forbidden: Direct secret read denied. Specify --keys <k1,k2> to request a scoped approval grant.'
            : 'Access forbidden: Insufficient permissions or wrong audience.';
        throw new PawthyCliError(
          formatApiError(error, {
            action: 'pull secrets',
            correlationId: correlation.commandId,
            forbiddenMessage,
            notFoundMessage: 'Project or Environment not found. It may have been deleted.',
            methodNotAllowedMessage:
              'Method not allowed: Server does not support secret reveal on this endpoint or method.',
          }),
          1,
          { cause: error }
        );
      }
    });
  });
