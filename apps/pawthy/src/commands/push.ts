import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs/promises';
import path from 'path';
import { getApiUrl } from '../config.js';
import { apiClient, buildApiUrl } from '../api.js';
import { loadCascadingEnvWithMetadata } from '../loader.js';
import { deserializeSecrets } from '../format.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import {
  formatApiError,
  getKeysWhitelist,
  requireToken,
  resolveProjectAndEnv,
  resolveTargetFileAndFormat,
  runCommandAction,
} from './shared.js';

export const pushCommand = new Command('push')
  .description(
    'Push local secrets to Purrmission, updating existing values. This does not remove secrets.'
  )
  .option(
    '-f, --file <path>',
    'Path to secret file (default: .env, secrets.json, secrets.yaml, or secrets.toml depending on format)'
  )
  .option('-F, --format <format>', 'Secret file format (env, json, yaml, toml)')
  .option('-E, --env <environment>', 'Environment variant (e.g. development, production)')
  .option('--force', 'Push secrets without confirmation')
  .option('-p, --project-id <id>', 'Project ID')
  .option('-e, --env-id <id>', 'Environment ID')
  .option('-k, --keys <list>', 'Comma-separated list of keys to push')
  .action(async (options) => {
    await runCommandAction(async () => {
      const token = requireToken();
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();

      const { projectId, envId, config } = await resolveProjectAndEnv(options);
      const { format, envPath, isFileExplicit, isFormatExplicit } = resolveTargetFileAndFormat(
        options,
        pushCommand,
        { applyEnvSuffix: false }
      );

      const useCascade = !isFileExplicit && !isFormatExplicit && format === 'env';

      try {
        // 1. Read and Parse secrets file(s)
        let secrets: Record<string, string>;
        if (useCascade) {
          const rootDir = process.cwd();
          const cascade = loadCascadingEnvWithMetadata({
            rootDir,
            environment: options.env,
          });
          secrets = cascade.secrets;
          if (cascade.loadedFiles.length > 0) {
            const displayFiles = cascade.loadedFiles.map((filePath) =>
              path.relative(rootDir, filePath)
            );
            console.log(
              chalk.dim(`Loaded env files (low -> high precedence): ${displayFiles.join(', ')}`)
            );
          } else {
            const profileNote = options.env ? ` for environment '${options.env}'` : '';
            console.log(chalk.dim(`No cascading env files found${profileNote}.`));
          }
        } else {
          let envContent: string;
          try {
            envContent = await fs.readFile(envPath, 'utf-8');
          } catch (error) {
            if (
              error instanceof Error &&
              'code' in error &&
              (error as NodeJS.ErrnoException).code === 'ENOENT'
            ) {
              throw new PawthyCliError(`File not found: ${envPath}`, 1, { cause: error });
            }
            throw error;
          }

          try {
            secrets = deserializeSecrets(envContent, format, envPath);
          } catch (parseError) {
            throw new PawthyCliError(
              parseError instanceof Error ? parseError.message : String(parseError),
              1,
              { cause: parseError }
            );
          }
        }

        // Whitelisting / selective keys sync (Issue #80)
        const keysWhitelist = getKeysWhitelist(options.keys, config);

        if (keysWhitelist) {
          const skippedKeys: string[] = [];
          const filteredSecrets: Record<string, string> = {};
          for (const [key, value] of Object.entries(secrets)) {
            if (keysWhitelist.has(key)) {
              filteredSecrets[key] = value;
            } else {
              skippedKeys.push(key);
            }
          }
          secrets = filteredSecrets;
          if (skippedKeys.length > 0) {
            console.log(
              chalk.yellow(`\n⚠️  Skipped pushing keys not in whitelist: ${skippedKeys.join(', ')}`)
            );
          }
        }

        if (Object.keys(secrets).length === 0) {
          console.log(chalk.yellow('No matching secrets found in the specified file.'));
          return;
        }

        // 2. Confirmation Prompt
        if (!options.force) {
          const inquirer = (await import('inquirer')).default;
          const { confirm } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'confirm',
              message: `You are about to push ${Object.keys(secrets).length} secrets to Purrmission. This may overwrite existing values. Continue?`,
              default: false,
            },
          ]);

          if (!confirm) {
            console.log(chalk.yellow('Push cancelled.'));
            return;
          }
        }

        console.log(chalk.dim(`Pushing ${Object.keys(secrets).length} secrets to Purrmission...`));

        // 3. Push to API
        await apiClient.put(
          buildApiUrl(apiUrl, ['api', 'projects', projectId, 'environments', envId, 'secrets']),
          { secrets },
          { token, correlation }
        );

        console.log(chalk.green('\n✅ Secrets pushed successfully!'));
      } catch (error: unknown) {
        if (error instanceof PawthyCliError) {
          throw error;
        }
        if (
          error instanceof Error &&
          'code' in error &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          throw new PawthyCliError(`File not found: ${envPath}`, 1, { cause: error });
        }
        const targetEnv = envId || 'this environment';
        throw new PawthyCliError(
          formatApiError(error, {
            action: 'push secrets',
            correlationId: correlation.commandId,
            forbiddenMessage: `Error: Insufficient permissions to push secrets to environment '${targetEnv}'. You require Owner or Writer permissions on this project to modify secrets.`,
            notFoundMessage: 'Project or Environment not found. It may have been deleted.',
            conflictMessage: 'Conflict detected: Remote secret version has changed.',
            badRequestPrefix: 'Validation failed:',
          }),
          1,
          { cause: error }
        );
      }
    });
  });
