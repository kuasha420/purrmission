import { Command } from 'commander';
import chalk from 'chalk';
import { clearGlobalToken, clearLocalToken } from '../config.js';
import { runCommandAction } from './shared.js';

export const logoutCommand = new Command('logout')
  .description('Clear stored Pawthy authentication tokens')
  .option('-l, --local', 'Clear only the local project token (.pawthy/config.json)')
  .option('-g, --global', 'Clear only the global token store')
  .action(async (options: { local?: boolean; global?: boolean }) => {
    await runCommandAction(async () => {
      const clearLocal = options.local || !options.global;
      const clearGlobal = options.global || !options.local;

      const cleared: string[] = [];

      if (clearLocal && clearLocalToken()) {
        cleared.push('local (.pawthy/config.json)');
      }

      if (clearGlobal && clearGlobalToken()) {
        cleared.push('global config');
      }

      if (cleared.length === 0) {
        console.log(chalk.yellow('No stored authentication tokens found.'));
        return;
      }

      console.log(chalk.green(`✅ Logged out. Cleared token from: ${cleared.join(', ')}.`));
    });
  });
