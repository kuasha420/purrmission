import { Command } from 'commander';
import chalk from 'chalk';
import { getApiUrl, getTokenWithSource } from '../config.js';
import { apiClient, buildApiUrl, isPawthyApiError } from '../api.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import { formatApiError, runCommandAction } from './shared.js';

interface CredentialSummary {
  id: string;
  revokedAt?: string | null;
}

export const whoamiCommand = new Command('whoami')
  .description('Show active API URL, authentication source, and validate the current session')
  .option('--json', 'Output session status as JSON')
  .action(async (options: { json?: boolean }) => {
    await runCommandAction(async () => {
      const apiUrl = getApiUrl();
      const { token, source } = getTokenWithSource();
      const correlation = createPawthyCorrelationContext();

      if (!token) {
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                authenticated: false,
                apiUrl,
                authSource: source,
                error: 'Not logged in',
              },
              null,
              2
            )
          );
          throw new PawthyCliError('Not logged in. Run `pawthy login` first.', 1);
        }
        throw new PawthyCliError(
          `Not logged in.\nAPI URL:     ${apiUrl}\nAuth Source: ${source}\nRun \`pawthy login\` to authenticate.`,
          1
        );
      }

      try {
        const res = await apiClient.get<CredentialSummary[]>(
          buildApiUrl(apiUrl, ['api', 'auth', 'credentials']),
          {
            token,
            correlation,
          }
        );

        const credentials = Array.isArray(res.data) ? res.data : [];
        const activeCredentialCount = credentials.filter((c) => !c.revokedAt).length;

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                authenticated: true,
                apiUrl,
                authSource: source,
                credentialCount: credentials.length,
                activeCredentialCount,
              },
              null,
              2
            )
          );
          return;
        }

        console.log(chalk.green('✅ Authenticated'));
        console.log(`API URL:     ${apiUrl}`);
        console.log(`Auth Source: ${source}`);
        console.log(`Credentials: ${activeCredentialCount} active / ${credentials.length} total`);
      } catch (error: unknown) {
        const errorMessage = formatApiError(error, {
          action: 'validate session',
          correlationId: correlation.commandId,
        });

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                authenticated: false,
                apiUrl,
                authSource: source,
                status: isPawthyApiError(error) ? error.status : undefined,
                error: errorMessage,
              },
              null,
              2
            )
          );
        }

        throw new PawthyCliError(errorMessage, 1, { cause: error });
      }
    });
  });
