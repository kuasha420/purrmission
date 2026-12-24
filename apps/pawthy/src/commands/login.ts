import { Command } from 'commander';
import boxen from 'boxen';
import chalk from 'chalk';
import { getApiUrl, setToken, type ConfigScope } from '../config.js';
import { apiClient, buildApiUrl, isPawthyApiError } from '../api.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import { runCommandAction } from './shared.js';

export const MAX_CONSECUTIVE_NETWORK_ERRORS = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export const loginCommand = new Command('login')
  .description('Authenticate with Purrmission using Device Flow')
  .option('-l, --local', 'Store session locally in .pawthy/config.json (per-project)')
  .action(async (options: { local?: boolean }) => {
    await runCommandAction(async () => {
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();
      console.log(chalk.dim(`Connecting to ${apiUrl}...`));

      // 1. Initiate Device Flow
      let initData: {
        device_code: string;
        user_code: string;
        verification_uri: string;
        expires_in: number;
        interval: number;
      };
      try {
        const initResponse = await apiClient.post<typeof initData>(
          buildApiUrl(apiUrl, ['api', 'auth', 'device', 'code']),
          undefined,
          { correlation }
        );
        initData = initResponse.data;
      } catch (error: unknown) {
        if (isPawthyApiError(error)) {
          throw new PawthyCliError(`Failed to initiate login: ${error.message}`, 1, {
            cause: error,
          });
        }
        throw new PawthyCliError('An unexpected error occurred.', 1, { cause: error });
      }

      const { device_code, user_code, verification_uri, interval } = initData;

      // 2. Display Code to User
      console.log(
        boxen(
          `${chalk.bold('Authenticate to Pawthy')}\n\n` +
            `1. Run this command in Discord:\n` +
            `   ${chalk.cyan(`/auth login code:${user_code}`)}\n\n` +
            `2. Or visit: ${chalk.cyan(verification_uri)}`,
          {
            padding: 1,
            margin: 1,
            borderColor: 'green',
            borderStyle: 'round',
          }
        )
      );

      console.log('Waiting for approval...');

      // 3. Poll for Token using an async loop with bounded consecutive network failures
      let pollInterval = (interval || 5) * 1000;
      const expiresInMs = (initData.expires_in || 1800) * 1000;
      const startTime = Date.now();
      let consecutiveNetworkErrors = 0;

      while (true) {
        await sleep(pollInterval);

        if (Date.now() - startTime > expiresInMs) {
          throw new PawthyCliError('\nAuthentication timed out. Please try again.', 1);
        }

        try {
          const tokenResponse = await apiClient.post<{
            access_token: string;
            token_type: string;
            expires_in: number;
          }>(
            buildApiUrl(apiUrl, ['api', 'auth', 'token']),
            {
              device_code,
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            },
            { correlation }
          );

          const { access_token } = tokenResponse.data;
          const scope: ConfigScope = options.local ? 'local' : 'global';
          setToken(access_token, scope);
          const locationMsg = options.local
            ? 'Saved to local config (.pawthy/config.json)'
            : 'Saved to global config';
          console.log(chalk.green('\nSuccessfully authenticated! 🎉'));
          console.log(chalk.dim(locationMsg));
          return;
        } catch (error: unknown) {
          if (isPawthyApiError(error) && error.status !== undefined) {
            consecutiveNetworkErrors = 0;
            const errorCode = error.code;

            if (errorCode === 'authorization_pending') {
              continue;
            }
            if (errorCode === 'slow_down') {
              pollInterval += 5000;
              continue;
            }
            if (errorCode === 'expired_token') {
              throw new PawthyCliError('\nSession expired. Please try again.', 1, { cause: error });
            }
            if (errorCode === 'access_denied') {
              throw new PawthyCliError('\nAccess denied by user.', 1, { cause: error });
            }
            if (errorCode === 'invalid_grant') {
              throw new PawthyCliError(
                '\nInvalid or replayed authorization request. Please try again.',
                1,
                { cause: error }
              );
            }
            throw new PawthyCliError(
              `\nAuthentication failed: ${errorCode || error.message || 'Unknown error'}`,
              1,
              { cause: error }
            );
          }

          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors >= MAX_CONSECUTIVE_NETWORK_ERRORS) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new PawthyCliError(
              `\nAuthentication aborted after ${consecutiveNetworkErrors} consecutive network errors: ${detail}`,
              1,
              { cause: error }
            );
          }
          console.error(
            chalk.yellow(
              `\nNetwork error during polling (${consecutiveNetworkErrors}/${MAX_CONSECUTIVE_NETWORK_ERRORS}). Retrying...`
            )
          );
        }
      }
    });
  });
