import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs/promises';
import { getApiUrl } from '../config.js';
import { apiClient, buildApiUrl, isPawthyApiError } from '../api.js';
import { serializeSecrets } from '../format.js';
import { createPawthyCorrelationContext, type PawthyCorrelationContext } from '../correlation.js';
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

const DEFAULT_SSE_IDLE_TIMEOUT_MS = 35_000;

interface RequestStatusPayload {
  requestId: string;
  status: string;
  grantId?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
}

type TerminalApprovalOutcome = 'APPROVED' | 'DENIED' | 'EXPIRED' | 'CANCELLED';

type SseWaitResult =
  | { outcome: TerminalApprovalOutcome }
  | { outcome: 'UNAUTHORIZED' }
  | { outcome: 'TIMEOUT' }
  | { outcome: 'FALLBACK'; reason: string };

function isTerminalStatus(status: string): status is TerminalApprovalOutcome {
  return (
    status === 'APPROVED' || status === 'DENIED' || status === 'EXPIRED' || status === 'CANCELLED'
  );
}

function parseSseEventStatus(
  rawData: string,
  expectedRequestId: string
): TerminalApprovalOutcome | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.requestId === 'string' &&
    record.requestId.length > 0 &&
    record.requestId !== expectedRequestId
  ) {
    return null;
  }
  if (typeof record.status === 'string' && isTerminalStatus(record.status)) {
    return record.status;
  }
  return null;
}

/**
 * Subscribe to the single-request SSE endpoint so approval decisions resolve
 * instantaneously. Automatically signals fallback to bounded polling if the
 * stream is unavailable, returns non-200, has a non-SSE content type, drops
 * prematurely, or is buffered/stalled by an intermediary proxy.
 */
async function waitForApprovalViaSse(params: {
  streamUrl: string;
  requestId: string;
  token: string;
  correlation: PawthyCorrelationContext;
  deadlineMs: number;
  idleTimeoutMs: number;
}): Promise<SseWaitResult> {
  const { streamUrl, requestId, token, correlation, deadlineMs, idleTimeoutMs } = params;
  const remainingAtStart = deadlineMs - Date.now();
  if (remainingAtStart <= 0) {
    return { outcome: 'TIMEOUT' };
  }

  const controller = new AbortController();
  let abortedByDeadline = false;
  let abortedByIdle = false;

  const deadlineTimer = setTimeout(() => {
    abortedByDeadline = true;
    controller.abort();
  }, remainingAtStart);

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      abortedByDeadline = true;
      controller.abort();
      return;
    }
    const waitMs = Math.min(idleTimeoutMs, remaining);
    idleTimer = setTimeout(() => {
      if (Date.now() >= deadlineMs) {
        abortedByDeadline = true;
      } else {
        abortedByIdle = true;
      }
      controller.abort();
    }, waitMs);
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    resetIdleTimer();

    const response = await apiClient.stream(streamUrl, {
      token,
      correlation,
      signal: controller.signal,
    });

    if (response.status === 401) {
      return { outcome: 'UNAUTHORIZED' };
    }

    if (response.status !== 200) {
      return { outcome: 'FALLBACK', reason: `http_${response.status}` };
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      return { outcome: 'FALLBACK', reason: 'non_sse_content_type' };
    }

    if (!response.body) {
      return { outcome: 'FALLBACK', reason: 'missing_stream_body' };
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const MAX_SSE_LINE_BUFFER_CHARS = 64 * 1024;
    let lineBuffer = '';
    let dataLines: string[] = [];

    const flushEvent = (): TerminalApprovalOutcome | null => {
      if (dataLines.length === 0) {
        return null;
      }
      const payload = dataLines.join('\n');
      dataLines = [];
      return parseSseEventStatus(payload, requestId);
    };

    const processLine = (line: string): TerminalApprovalOutcome | null => {
      if (line === '') {
        return flushEvent();
      }
      if (line.startsWith(':')) {
        return null;
      }
      if (line.startsWith('data:')) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
      return null;
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      resetIdleTimer();
      lineBuffer += decoder.decode(value, { stream: true });

      // Split complete lines while preserving a trailing '\r' in case '\r\n' spans chunks.
      while (true) {
        const newlineIdx = lineBuffer.indexOf('\n');
        if (
          (newlineIdx === -1 && lineBuffer.length > MAX_SSE_LINE_BUFFER_CHARS) ||
          newlineIdx > MAX_SSE_LINE_BUFFER_CHARS
        ) {
          return { outcome: 'FALLBACK', reason: 'stream_line_too_long' };
        }
        if (newlineIdx === -1) {
          break;
        }
        let rawLine = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        if (rawLine.endsWith('\r')) {
          rawLine = rawLine.slice(0, -1);
        }
        const terminal = processLine(rawLine);
        if (terminal !== null) {
          return { outcome: terminal };
        }
      }
    }

    // Flush any final buffered bytes/event on EOF.
    lineBuffer += decoder.decode();
    if (lineBuffer.length > MAX_SSE_LINE_BUFFER_CHARS) {
      return { outcome: 'FALLBACK', reason: 'stream_line_too_long' };
    }
    if (lineBuffer.length > 0) {
      const trailingLine = lineBuffer.endsWith('\r') ? lineBuffer.slice(0, -1) : lineBuffer;
      const terminalFromLine = processLine(trailingLine);
      if (terminalFromLine !== null) {
        return { outcome: terminalFromLine };
      }
    }
    const terminalFromEof = flushEvent();
    if (terminalFromEof !== null) {
      return { outcome: terminalFromEof };
    }

    return { outcome: 'FALLBACK', reason: 'stream_closed_before_terminal' };
  } catch {
    if (abortedByDeadline) {
      return { outcome: 'TIMEOUT' };
    }
    if (abortedByIdle) {
      return { outcome: 'FALLBACK', reason: 'stream_idle_timeout' };
    }
    return { outcome: 'FALLBACK', reason: 'stream_error' };
  } finally {
    clearTimeout(deadlineTimer);
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
    }
    if (reader !== null) {
      await reader.cancel().catch(() => {});
    }
  }
}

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
          const rawSseIdle = Number(process.env.PAWTHY_SSE_IDLE_TIMEOUT_MS);
          const sseIdleTimeoutMs =
            Number.isFinite(rawSseIdle) && rawSseIdle > 0
              ? Math.min(rawSseIdle, 300000)
              : DEFAULT_SSE_IDLE_TIMEOUT_MS;

          const startTime = Date.now();
          const deadlineMs = startTime + timeoutMs;
          let approvedGrantId: string | null = null;
          const requestStatusUrl = buildApiUrl(apiUrl, ['api', 'requests', requestId]);
          const requestStreamUrl = buildApiUrl(apiUrl, ['api', 'requests', requestId, 'stream']);

          // 1a. Try real-time SSE stream first for instantaneous resolution.
          const sseResult = await waitForApprovalViaSse({
            streamUrl: requestStreamUrl,
            requestId,
            token,
            correlation,
            deadlineMs,
            idleTimeoutMs: sseIdleTimeoutMs,
          });

          if (sseResult.outcome === 'UNAUTHORIZED') {
            throw new PawthyCliError('\nSession expired during polling. Please log in again.', 1);
          }
          if (sseResult.outcome === 'DENIED') {
            throw new PawthyCliError(
              `\n❌ Access request ${requestId} was denied by a Guardian.`,
              1
            );
          }
          if (sseResult.outcome === 'EXPIRED' || sseResult.outcome === 'CANCELLED') {
            throw new PawthyCliError(
              `\n❌ Access request ${requestId} has ${sseResult.outcome.toLowerCase()}.`,
              1
            );
          }
          if (sseResult.outcome === 'TIMEOUT') {
            throw new PawthyCliError(
              `\nTimed out waiting for approval of request ${requestId}.`,
              1
            );
          }

          if (sseResult.outcome === 'APPROVED') {
            // SSE frames are strictly metadata-only; fetch grantId via authenticated status endpoint.
            try {
              const reqRes = await apiClient.get<RequestStatusPayload>(requestStatusUrl, {
                token,
                correlation,
              });
              if (reqRes.data.status === 'APPROVED' && reqRes.data.grantId) {
                approvedGrantId = reqRes.data.grantId;
                console.log(chalk.green('\n✅ Request approved! Retrieving secrets...'));
              }
            } catch (fetchErr: unknown) {
              if (isPawthyApiError(fetchErr)) {
                if (fetchErr.status === 401) {
                  throw new PawthyCliError(
                    '\nSession expired during polling. Please log in again.',
                    1,
                    { cause: fetchErr }
                  );
                }
                if (fetchErr.status === 403) {
                  throw new PawthyCliError(`\nAccess forbidden for request ${requestId}.`, 1, {
                    cause: fetchErr,
                  });
                }
                if (fetchErr.status === 404) {
                  throw new PawthyCliError(`\nRequest ${requestId} not found.`, 1, {
                    cause: fetchErr,
                  });
                }
              }
              // Transient error fetching grantId -> fall through to bounded polling loop.
            }
          }

          // 1b. Graceful bounded polling fallback if SSE was unavailable, obstructed, or incomplete.
          let currentInterval = initialIntervalMs;
          while (!approvedGrantId && Date.now() < deadlineMs) {
            await new Promise((resolve) => setTimeout(resolve, currentInterval));

            try {
              const reqRes = await apiClient.get<RequestStatusPayload>(requestStatusUrl, {
                token,
                correlation,
              });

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
