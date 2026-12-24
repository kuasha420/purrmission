import { Command } from 'commander';
import chalk from 'chalk';
import { getApiUrl } from '../config.js';
import { apiClient, buildApiUrl } from '../api.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import { formatApiError, requireToken, runCommandAction } from './shared.js';

export interface CredentialSummary {
  id: string;
  name: string;
  type: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
}

function toSafeCredentialOutput(cred: CredentialSummary) {
  return {
    id: cred.id,
    name: cred.name,
    type: cred.type,
    status: cred.revokedAt ? 'REVOKED' : 'ACTIVE',
    createdAt: cred.createdAt,
    expiresAt: cred.expiresAt ?? null,
    revokedAt: cred.revokedAt ?? null,
    revokedReason: cred.revokedReason ?? null,
    lastUsedAt: cred.lastUsedAt ?? null,
  };
}

export const tokensCommand = new Command('tokens')
  .alias('token')
  .description('Manage user-scoped Pawthy tokens and credentials');

tokensCommand
  .command('list')
  .alias('ls')
  .description('List all credentials and active sessions for the authenticated user')
  .option('--json', 'Output credentials as JSON')
  .action(async (options: { json?: boolean }) => {
    await runCommandAction(async () => {
      const token = requireToken();
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();

      try {
        if (!options.json) {
          console.log(chalk.dim('Fetching credentials...'));
        }

        const res = await apiClient.get<CredentialSummary[]>(
          buildApiUrl(apiUrl, ['api', 'auth', 'credentials']),
          { token, correlation }
        );

        const credentials = Array.isArray(res.data) ? res.data : [];

        if (options.json) {
          // Plaintext, prefix, and digest are strictly excluded from JSON output
          console.log(JSON.stringify(credentials.map(toSafeCredentialOutput), null, 2));
          return;
        }

        if (credentials.length === 0) {
          console.log(chalk.yellow('No credentials found for current user.'));
          return;
        }

        console.log(chalk.bold(`\nFound ${credentials.length} credential(s):\n`));

        for (const cred of credentials) {
          const isRevoked = Boolean(cred.revokedAt);
          const status = isRevoked
            ? chalk.red(`REVOKED (${cred.revokedReason || 'revoked'})`)
            : chalk.green('ACTIVE');

          const createdAtStr = formatTimestamp(cred.createdAt, 'N/A');
          const expiresAtStr = formatTimestamp(cred.expiresAt, 'Never');
          const lastUsedStr = formatTimestamp(cred.lastUsedAt, 'Never');

          // Plaintext, prefix, and digest are strictly excluded from output
          console.log(`• ${chalk.cyan(cred.name)} (${status})`);
          console.log(`  ID:         ${cred.id}`);
          console.log(`  Type:       ${cred.type}`);
          console.log(`  Created:    ${createdAtStr}`);
          console.log(`  Expires:    ${expiresAtStr}`);
          console.log(`  Last Used:  ${lastUsedStr}`);
          if (isRevoked && cred.revokedAt) {
            console.log(`  Revoked At: ${formatTimestamp(cred.revokedAt, 'N/A')}`);
          }
          console.log('');
        }
      } catch (error: unknown) {
        throw new PawthyCliError(
          formatApiError(error, {
            action: 'list credentials',
            correlationId: correlation.commandId,
          }),
          1,
          { cause: error }
        );
      }
    });
  });

tokensCommand
  .command('revoke <credentialId>')
  .alias('rm')
  .alias('delete')
  .description('Revoke a credential by its ID')
  .action(async (credentialId: string) => {
    await runCommandAction(async () => {
      const token = requireToken();
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();

      if (!credentialId || credentialId.trim().length === 0) {
        throw new PawthyCliError('Credential ID is required.', 1);
      }

      const trimmedId = credentialId.trim();

      try {
        console.log(chalk.dim(`Revoking credential ${trimmedId}...`));
        await apiClient.delete(buildApiUrl(apiUrl, ['api', 'auth', 'credentials', trimmedId]), {
          token,
          correlation,
        });

        console.log(chalk.green(`\n✅ Credential ${trimmedId} has been successfully revoked.`));
      } catch (error: unknown) {
        throw new PawthyCliError(
          formatApiError(error, {
            action: 'revoke credential',
            correlationId: correlation.commandId,
            forbiddenMessage:
              'Access forbidden: You do not have permission to revoke this credential.',
            notFoundMessage: `Credential ${trimmedId} not found.`,
          }),
          1,
          { cause: error }
        );
      }
    });
  });

function formatTimestamp(val: string | null | undefined, fallback: string): string {
  if (!val) return fallback;
  const d = new Date(val);
  return isNaN(d.getTime()) ? String(val) : d.toISOString();
}
