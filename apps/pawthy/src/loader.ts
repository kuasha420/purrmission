import fs from 'node:fs';
import path from 'node:path';
import { deserializeSecrets } from './format.js';

/**
 * Returns candidate .env file paths in order from lowest precedence to highest precedence.
 *
 * Cascading precedence (lowest to highest):
 * .env < .env.{environment} < .env.local < .env.{environment}.local
 */
export function getCandidateEnvFiles(rootDir: string, environment?: string): string[] {
  const baseDir = path.resolve(rootDir);
  const candidateNames: string[] = ['.env'];

  if (environment && environment.trim() !== '') {
    const env = environment.trim();
    candidateNames.push(`.env.${env}`);
    candidateNames.push('.env.local');
    candidateNames.push(`.env.${env}.local`);
  } else {
    candidateNames.push('.env.local');
  }

  return candidateNames.map((filename) => path.join(baseDir, filename));
}

export interface CascadingEnvResult {
  secrets: Record<string, string>;
  loadedFiles: string[];
}

/**
 * Loads and merges environment variables from cascading .env files,
 * returning both merged secrets and the ordered list of loaded file paths.
 * Missing files (ENOENT) are gracefully skipped.
 */
export function loadCascadingEnvWithMetadata(
  options: { rootDir?: string; environment?: string } = {}
): CascadingEnvResult {
  const rootDir = options.rootDir || process.cwd();
  const files = getCandidateEnvFiles(rootDir, options.environment);
  const secrets: Record<string, string> = {};
  const loadedFiles: string[] = [];

  for (const filePath of files) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed = deserializeSecrets(content, 'env', filePath);
      Object.assign(secrets, parsed);
      loadedFiles.push(filePath);
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      throw error;
    }
  }

  return { secrets, loadedFiles };
}

/**
 * Loads and merges environment variables from cascading .env files.
 * Missing files (ENOENT) are gracefully skipped.
 * Values from higher precedence files override lower precedence files.
 */
export function loadCascadingEnv(
  options: { rootDir?: string; environment?: string } = {}
): Record<string, string> {
  return loadCascadingEnvWithMetadata(options).secrets;
}
