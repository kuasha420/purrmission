#!/usr/bin/env node

import { Command } from 'commander';

import packageJson from '../package.json' with { type: 'json' };
import { loginCommand } from './commands/login.js';
import { logoutCommand } from './commands/logout.js';
import { whoamiCommand } from './commands/whoami.js';
import { initCommand } from './commands/init.js';
import { pushCommand } from './commands/push.js';
import { pullCommand } from './commands/pull.js';
import { tokensCommand } from './commands/tokens.js';

const program = new Command();

program
  .name('pawthy')
  .description('Official CLI for Purrmission Credential Sync')
  .version(packageJson.version);

program.addCommand(loginCommand);
program.addCommand(logoutCommand);
program.addCommand(whoamiCommand);
program.addCommand(initCommand);
program.addCommand(pushCommand);
program.addCommand(pullCommand);
program.addCommand(tokensCommand);

program.parse(process.argv);
