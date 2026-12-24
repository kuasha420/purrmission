import Conf from 'conf';
import { randomBytes } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import { PawthyCliError } from './errors.js';

export const DEFAULT_API_URL = 'https://purrmission.infra.purrfecthq.com';

interface PawthyConfig {
  token?: string;
  projectId?: string;
  envId?: string;
  apiUrl?: string;
}

interface LocalConfig {
  token?: string;
}

export interface ProjectConfig {
  projectId?: string;
  envId?: string;
  keys?: string[];
  syncKeys?: string[];
}

export type ConfigScope = 'local' | 'global';
export type AuthSource = 'local' | 'global' | 'none';

export const config = new Conf<PawthyConfig>({
  projectName: 'pawthy',
  defaults: {
    apiUrl: DEFAULT_API_URL,
  },
});

const LOCAL_CONFIG_DIR = '.pawthy';
const LOCAL_CONFIG_FILE = 'config.json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Find the nearest project root walking up from the start directory.
 * Looks for .pawthyrc, .pawthy/ directory, or a .git/ directory.
 */
export function findProjectRoot(startDir: string = process.cwd()): string {
  const resolvedStart = path.resolve(startDir);
  let current = resolvedStart;
  while (true) {
    if (fs.existsSync(path.join(current, '.pawthyrc'))) {
      return current;
    }
    const pawthyDir = path.join(current, LOCAL_CONFIG_DIR);
    try {
      if (fs.statSync(pawthyDir).isDirectory()) {
        return current;
      }
    } catch {
      // Ignore
    }
    if (fs.existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return resolvedStart;
}

/**
 * Get the path to the local config directory (.pawthy/)
 */
export function getLocalConfigDir(): string {
  return path.join(findProjectRoot(), LOCAL_CONFIG_DIR);
}

/**
 * Get the path to the local config file (.pawthy/config.json)
 */
export function getLocalConfigPath(): string {
  return path.join(getLocalConfigDir(), LOCAL_CONFIG_FILE);
}

/**
 * Read local config from .pawthy/config.json if it exists.
 * Warnings are strictly written to stderr so stdout remains clean for piping/--json.
 */
function readLocalConfig(): LocalConfig | null {
  const configPath = getLocalConfigPath();
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    if (!isPlainObject(parsed)) {
      console.error(
        chalk.yellow(`Warning: Invalid local config at ${configPath}. Expected a JSON object.`)
      );
      return null;
    }
    // Validate token is a string if present
    if (parsed.token !== undefined && typeof parsed.token !== 'string') {
      console.error(
        chalk.yellow(
          `Warning: Invalid token type in local config at ${configPath}. Expected string.`
        )
      );
      return null;
    }
    return parsed as LocalConfig;
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    // Silently return null if file doesn't exist (expected case)
    if (err.code === 'ENOENT') {
      return null;
    }
    // For other errors (permissions, malformed JSON), warn the user on stderr
    console.error(
      chalk.yellow(
        `Warning: Could not read local config at ${configPath}. It may be malformed or have permission issues.`
      )
    );
    return null;
  }
}

function bestEffortChmod(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Ignore if permissions cannot be set (e.g., on some platforms/filesystems)
  }
}

/**
 * Write local config to .pawthy/config.json atomically.
 * Enforces restrictive permissions on both directory (0o700) and file (0o600).
 */
function writeLocalConfig(localConfig: LocalConfig): void {
  const configDir = getLocalConfigDir();
  const configPath = getLocalConfigPath();
  const tmpPath = path.join(
    configDir,
    `.${LOCAL_CONFIG_FILE}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  );

  let fd: number | undefined;
  try {
    // Ensure .pawthy directory exists with restricted permissions
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    bestEffortChmod(configDir, 0o700);

    // Atomic write via temp file in same directory with owner-only mode
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    bestEffortChmod(tmpPath, 0o600);
    fs.writeFileSync(fd, JSON.stringify(localConfig, null, 2), { encoding: 'utf-8' });
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, configPath);
    bestEffortChmod(configPath, 0o600);
  } catch (error: unknown) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore
    }
    throw new PawthyCliError(
      `Error: Could not write to local config file at ${configPath}. Please check permissions.`,
      1,
      { cause: error }
    );
  }
}

/**
 * Get token from local config if it exists
 */
function getLocalToken(): string | undefined {
  const localConfig = readLocalConfig();
  return localConfig?.token;
}

/**
 * Set token in local config
 */
function setLocalToken(token: string): void {
  const localConfig = readLocalConfig() || {};
  localConfig.token = token;
  writeLocalConfig(localConfig);
}

/**
 * Clear token from local config (.pawthy/config.json).
 * Returns true if a local token was present and cleared.
 */
export function clearLocalToken(): boolean {
  const configPath = getLocalConfigPath();
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw new PawthyCliError(
      `Error: Could not read local config file at ${configPath}. Please check permissions.`,
      1,
      { cause: error }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Malformed local config: remove it so stale/corrupt auth state is cleared safely
    fs.unlinkSync(configPath);
    return true;
  }

  if (!isPlainObject(parsed)) {
    fs.unlinkSync(configPath);
    return true;
  }

  if (parsed.token === undefined) {
    return false;
  }

  const remaining = { ...parsed };
  delete remaining.token;
  if (Object.keys(remaining).length === 0) {
    fs.unlinkSync(configPath);
  } else {
    writeLocalConfig(remaining as LocalConfig);
  }
  return true;
}

/**
 * Clear token from global config store.
 * Returns true if a global token was present and cleared.
 */
export function clearGlobalToken(): boolean {
  const existing = config.get('token');
  if (existing === undefined) {
    return false;
  }
  config.delete('token');
  return true;
}

/**
 * Ensure .pawthy/ is in .gitignore (or warn on stderr if no gitignore exists)
 */
export function ensureGitignore(): void {
  const gitignorePath = path.join(findProjectRoot(), '.gitignore');
  const pawthyEntry = LOCAL_CONFIG_DIR + '/';

  try {
    if (fs.existsSync(gitignorePath)) {
      const content = fs.readFileSync(gitignorePath, 'utf-8');
      // Check if .pawthy/ is already in .gitignore (exact line match)
      const lines = content.split('\n').map((line) => line.trim());
      if (!lines.includes(pawthyEntry) && !lines.includes(LOCAL_CONFIG_DIR)) {
        // Append .pawthy/ to .gitignore
        const newContent = content.endsWith('\n')
          ? content + pawthyEntry + '\n'
          : content + '\n' + pawthyEntry + '\n';
        fs.writeFileSync(gitignorePath, newContent, 'utf-8');
        console.error(chalk.dim(`Added '${pawthyEntry}' to .gitignore`));
      }
    } else {
      // No .gitignore exists, warn the user on stderr
      console.error(
        chalk.yellow(
          `Warning: No .gitignore found. Consider adding '${pawthyEntry}' to your .gitignore`
        )
      );
    }
  } catch (error) {
    console.error(
      chalk.yellow(`Warning: Could not update .gitignore: ${(error as Error).message}`)
    );
  }
}

/**
 * Get token along with where it was loaded from (Local > Global priority).
 */
export function getTokenWithSource(): { token?: string; source: AuthSource } {
  const localToken = getLocalToken();
  if (localToken) {
    return { token: localToken, source: 'local' };
  }
  const globalToken = config.get('token');
  if (globalToken) {
    return { token: globalToken, source: 'global' };
  }
  return { token: undefined, source: 'none' };
}

/**
 * Get token with Local > Global priority
 */
export function getToken(): string | undefined {
  return getTokenWithSource().token;
}

/**
 * Set token in the specified scope (default: global)
 */
export function setToken(token: string, scope: ConfigScope = 'global'): void {
  if (scope === 'local') {
    setLocalToken(token);
    ensureGitignore();
    return;
  }
  config.set('token', token);
  if (typeof config.path === 'string' && config.path.length > 0) {
    bestEffortChmod(config.path, 0o600);
  }
}

export function getApiUrl(): string {
  return process.env.PAWTHY_API_URL || config.get('apiUrl') || DEFAULT_API_URL;
}

export function setApiUrl(url: string): void {
  config.set('apiUrl', url);
}

export function clearConfig(): void {
  config.clear();
}

function validateProjectConfig(parsed: unknown, filePath: string): ProjectConfig {
  if (!isPlainObject(parsed)) {
    throw new PawthyCliError(
      `Error: Invalid project configuration in ${filePath}. Expected a JSON object.`,
      1
    );
  }

  const result: ProjectConfig = {};

  if (parsed.projectId !== undefined) {
    if (typeof parsed.projectId !== 'string') {
      throw new PawthyCliError(`Error: Invalid 'projectId' in ${filePath}. Expected a string.`, 1);
    }
    result.projectId = parsed.projectId;
  }

  if (parsed.envId !== undefined) {
    if (typeof parsed.envId !== 'string') {
      throw new PawthyCliError(`Error: Invalid 'envId' in ${filePath}. Expected a string.`, 1);
    }
    result.envId = parsed.envId;
  }

  if (parsed.keys !== undefined) {
    if (!Array.isArray(parsed.keys) || !parsed.keys.every((k) => typeof k === 'string')) {
      throw new PawthyCliError(
        `Error: Invalid 'keys' in ${filePath}. Expected an array of strings.`,
        1
      );
    }
    result.keys = parsed.keys;
  }

  if (parsed.syncKeys !== undefined) {
    if (!Array.isArray(parsed.syncKeys) || !parsed.syncKeys.every((k) => typeof k === 'string')) {
      throw new PawthyCliError(
        `Error: Invalid 'syncKeys' in ${filePath}. Expected an array of strings.`,
        1
      );
    }
    result.syncKeys = parsed.syncKeys;
  }

  return result;
}

async function readProjectConfigFile(
  filePath: string,
  label: string
): Promise<ProjectConfig | null> {
  try {
    const content = await fs.promises.readFile(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    return validateProjectConfig(parsed, filePath);
  } catch (error: unknown) {
    if (error instanceof PawthyCliError) {
      throw error;
    }
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return null;
    }
    if (error instanceof SyntaxError) {
      throw new PawthyCliError(
        `Error: Could not parse ${label} at ${filePath}. It appears to be malformed.`,
        1,
        { cause: error }
      );
    }
    throw new PawthyCliError(`Error: Failed to read ${label} from ${filePath}: ${err.message}`, 1, {
      cause: error,
    });
  }
}

export async function getProjectConfig(): Promise<ProjectConfig | null> {
  const root = findProjectRoot();
  const configPath = path.join(root, '.pawthyrc');
  const localConfigPath = path.join(root, '.pawthyrc.local');

  const baseConfig = await readProjectConfigFile(configPath, 'project configuration file');
  const localConfig = await readProjectConfigFile(
    localConfigPath,
    'local project configuration file'
  );

  const configData: ProjectConfig = {
    ...(baseConfig ?? {}),
    ...(localConfig ?? {}),
  };

  if (Object.keys(configData).length === 0) {
    return null;
  }

  return configData;
}
