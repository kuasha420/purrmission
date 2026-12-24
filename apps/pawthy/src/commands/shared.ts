import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import { getProjectConfig, getToken, type ProjectConfig } from '../config.js';
import { resolveFileAndFormat, type SecretFormat } from '../format.js';
import { isPawthyApiError } from '../api.js';
import { isPawthyCliError, PawthyCliError } from '../errors.js';

export type { ProjectConfig };

export interface ResolvedProjectEnv {
  projectId: string;
  envId: string;
  config: ProjectConfig | null;
}

export interface ResolvedTargetFile {
  file: string;
  format: SecretFormat;
  envPath: string;
  isFileExplicit: boolean;
  isFormatExplicit: boolean;
}

export function requireToken(message = 'You must be logged in. Run `pawthy login` first.'): string {
  const token = getToken();
  if (!token) {
    throw new PawthyCliError(message, 1);
  }
  return token;
}

export async function resolveProjectAndEnv(options: {
  projectId?: string;
  envId?: string;
  keys?: string;
}): Promise<ResolvedProjectEnv> {
  let projectId = options.projectId;
  let envId = options.envId;
  let config: ProjectConfig | null = null;

  if (!projectId || !envId || !options.keys) {
    config = await getProjectConfig();
    projectId = projectId || config?.projectId || process.env.PAWTHY_PROJECT_ID;
    envId = envId || config?.envId || process.env.PAWTHY_ENV_ID;
  }

  if (!projectId || !envId) {
    throw new PawthyCliError(
      'Project ID and Environment ID must be specified (via CLI flags -p/-e, env vars PAWTHY_PROJECT_ID/PAWTHY_ENV_ID, or .pawthyrc config).',
      1
    );
  }

  return { projectId, envId, config };
}

export function resolveTargetFileAndFormat(
  options: { file?: string; format?: string; env?: string },
  command: Command,
  config: { applyEnvSuffix?: boolean } = {}
): ResolvedTargetFile {
  let file: string;
  let format: SecretFormat;
  try {
    const resolved = resolveFileAndFormat(options.file, options.format);
    file = resolved.file;
    format = resolved.format;
  } catch (error: unknown) {
    throw new PawthyCliError(error instanceof Error ? error.message : String(error), 1, {
      cause: error,
    });
  }

  const isFileExplicit = command.getOptionValueSource('file') === 'cli';
  const isFormatExplicit = command.getOptionValueSource('format') === 'cli';

  if (
    config.applyEnvSuffix !== false &&
    options.env &&
    !isFileExplicit &&
    !isFormatExplicit &&
    format === 'env'
  ) {
    file = `.env.${options.env}`;
  }

  const envPath = path.resolve(process.cwd(), file);
  return { file, format, envPath, isFileExplicit, isFormatExplicit };
}

export function getKeysWhitelist(
  optionsKeys?: string,
  config?: { keys?: string[]; syncKeys?: string[] } | null
): Set<string> | null {
  if (optionsKeys) {
    const keys = optionsKeys
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k.length > 0);
    return keys.length > 0 ? new Set(keys) : null;
  }

  if (config) {
    const keys = config.keys || config.syncKeys;
    if (Array.isArray(keys)) {
      const normalized = keys
        .map((k) => (typeof k === 'string' ? k.trim() : ''))
        .filter((k) => k.length > 0);
      return normalized.length > 0 ? new Set(normalized) : null;
    }
  }

  return null;
}

/**
 * Write a file atomically via a temporary sibling file and rename.
 * Ensures restrictive permissions (default 0o600) are applied before contents are visible.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode = 0o600
): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.pawthy-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx', mode);
    try {
      await handle.chmod(mode);
    } catch {
      // Best-effort on filesystems that do not support POSIX chmod
    }
    await handle.writeFile(content, { encoding: 'utf-8' });
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export interface ApiErrorMessages {
  action: string;
  correlationId?: string;
  forbiddenMessage?: string;
  notFoundMessage?: string;
  conflictMessage?: string;
  methodNotAllowedMessage?: string;
  badRequestPrefix?: string;
}

export function formatApiError(error: unknown, messages: ApiErrorMessages): string {
  if (isPawthyApiError(error)) {
    const cid = error.correlationId || messages.correlationId;
    if (error.status === 401) {
      return 'Session expired or revoked. Please run `pawthy login` again.';
    }
    if (error.status === 403) {
      return (
        messages.forbiddenMessage || 'Access forbidden: Insufficient permissions or wrong audience.'
      );
    }
    if (error.status === 404) {
      return messages.notFoundMessage || 'Requested resource was not found.';
    }
    if (error.status === 405 && messages.methodNotAllowedMessage) {
      return messages.methodNotAllowedMessage;
    }
    if (error.status === 409 && messages.conflictMessage) {
      return messages.conflictMessage;
    }
    if (error.status === 400 && messages.badRequestPrefix) {
      const data = error.data as
        | { error?: string; message?: string; details?: unknown }
        | undefined;
      const msg = data?.error || data?.message;
      const details = data?.details ? `\nDetails: ${JSON.stringify(data.details, null, 2)}` : '';
      return `${messages.badRequestPrefix}${msg ? ` ${String(msg)}` : ''}${details}`;
    }
    const suffix = cid ? ` (Correlation ID: ${cid})` : '';
    return `Failed to ${messages.action}: ${error.message}${suffix}`;
  }

  return `An error occurred: ${error instanceof Error ? error.message : String(error)}`;
}

export function exitWithCommandError(error: unknown): never {
  if (isPawthyCliError(error)) {
    console.error(chalk.red(error.message));
    process.exit(error.exitCode);
  }
  console.error(
    chalk.red(`An error occurred: ${error instanceof Error ? error.message : String(error)}`)
  );
  process.exit(1);
}

export async function runCommandAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error: unknown) {
    exitWithCommandError(error);
  }
}
