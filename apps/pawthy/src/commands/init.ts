import { Command } from 'commander';
import inquirer from 'inquirer';
import chalk from 'chalk';
import fs from 'fs/promises';
import path from 'path';
import { getApiUrl, findProjectRoot } from '../config.js';
import { apiClient, buildApiUrl } from '../api.js';
import { createPawthyCorrelationContext } from '../correlation.js';
import { PawthyCliError } from '../errors.js';
import { formatApiError, requireToken, runCommandAction } from './shared.js';

interface Project {
  id: string;
  name: string;
}

interface Environment {
  id: string;
  name: string;
  slug: string;
}

export const initCommand = new Command('init')
  .description('Initialize a new project in the current directory')
  .action(async () => {
    await runCommandAction(async () => {
      const token = requireToken(
        'You must be logged in to initialize a project. Run `pawthy login` first.'
      );
      const apiUrl = getApiUrl();
      const correlation = createPawthyCorrelationContext();

      try {
        console.log(chalk.dim('Fetching projects...'));

        // 1. Fetch Projects
        const projectsRes = await apiClient.get<Project[]>(
          buildApiUrl(apiUrl, ['api', 'projects']),
          { token, correlation }
        );

        let projects = projectsRes.data;

        // Helper to create a project
        const createProject = async (): Promise<Project> => {
          const { projectName, projectDescription } = await inquirer.prompt([
            {
              type: 'input',
              name: 'projectName',
              message: 'Project name:',
              validate: (input: string) => input.trim().length > 0 || 'Project name is required',
            },
            {
              type: 'input',
              name: 'projectDescription',
              message: 'Project description (optional):',
            },
          ]);

          console.log(chalk.dim('Creating project...'));

          try {
            const createRes = await apiClient.post<Project>(
              buildApiUrl(apiUrl, ['api', 'projects']),
              {
                name: projectName.trim(),
                description: projectDescription?.trim() || undefined,
              },
              { token, correlation }
            );

            const newProject = createRes.data;
            console.log(chalk.green(`✅ Project "${newProject.name}" created!`));
            return newProject;
          } catch (error: unknown) {
            throw new PawthyCliError(
              formatApiError(error, {
                action: 'create project',
                correlationId: correlation.commandId,
                conflictMessage:
                  'A project with this name already exists. Please choose a different name.',
                forbiddenMessage: 'You do not have permission to create a project.',
                badRequestPrefix: 'Invalid project data.',
              }),
              1,
              { cause: error }
            );
          }
        };

        let selectedProjectId: string;

        if (projects.length === 0) {
          const { shouldCreate } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'shouldCreate',
              message: 'No projects found. Create one?',
              default: false,
            },
          ]);

          if (!shouldCreate) {
            console.log(chalk.yellow('No project selected. Exiting.'));
            return;
          }

          const newProject = await createProject();
          projects = [newProject];
          selectedProjectId = newProject.id;
        } else {
          // 2. Select Project (with Create Option)
          const choices = [
            ...projects.map((p) => ({
              name: p.name,
              value: p.id,
            })),
            new inquirer.Separator(),
            { name: chalk.green('+ Create New Project'), value: 'CREATE_NEW' },
          ];

          const { projectId } = await inquirer.prompt([
            {
              type: 'list',
              name: 'projectId',
              message: 'Select a project:',
              choices,
              loop: false,
            },
          ]);

          if (projectId === 'CREATE_NEW') {
            const newProject = await createProject();
            projects.push(newProject);
            selectedProjectId = newProject.id;
          } else {
            selectedProjectId = projectId;
          }
        }

        // 3. Fetch Environments
        const envsRes = await apiClient.get<Environment[]>(
          buildApiUrl(apiUrl, ['api', 'projects', selectedProjectId, 'environments']),
          { token, correlation }
        );

        let envs = envsRes.data;

        if (envs.length === 0) {
          const { shouldCreateEnv } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'shouldCreateEnv',
              message: 'No environments found. Create one?',
              default: true,
            },
          ]);

          if (!shouldCreateEnv) {
            console.log(chalk.yellow('No environment selected. Exiting.'));
            return;
          }

          const { envName, envSlug } = await inquirer.prompt([
            {
              type: 'input',
              name: 'envName',
              message: 'Environment name (e.g., Production):',
              default: 'Production',
              validate: (input: string) =>
                input.trim().length > 0 || 'Environment name is required',
            },
            {
              type: 'input',
              name: 'envSlug',
              message: 'Environment slug (e.g., prod):',
              default: 'prod',
              validate: (input: string) =>
                input.trim().length > 0 || 'Environment slug is required',
            },
          ]);

          console.log(chalk.dim('Creating environment...'));

          try {
            const createEnvRes = await apiClient.post<Environment>(
              buildApiUrl(apiUrl, ['api', 'projects', selectedProjectId, 'environments']),
              {
                name: envName.trim(),
                slug: envSlug.trim(),
              },
              { token, correlation }
            );

            const newEnv = createEnvRes.data;
            console.log(chalk.green(`✅ Environment "${newEnv.name}" created!`));
            envs = [newEnv];
          } catch (error: unknown) {
            throw new PawthyCliError(
              formatApiError(error, {
                action: 'create environment',
                correlationId: correlation.commandId,
                conflictMessage: 'An environment with this slug already exists.',
                forbiddenMessage:
                  'You do not have permission to create an environment in this project. Only the project owner can create environments.',
                badRequestPrefix: 'Invalid environment data.',
              }),
              1,
              { cause: error }
            );
          }
        }

        // 4. Select Environment
        const { envId } = await inquirer.prompt([
          {
            type: 'list',
            name: 'envId',
            message: 'Select an environment:',
            choices: envs.map((e) => ({
              name: `${e.name} (${e.slug})`,
              value: e.id,
            })),
          },
        ]);

        // 5. Write .pawthyrc
        const projectConfig = {
          projectId: selectedProjectId,
          envId,
        };

        const targetDir = findProjectRoot();
        const configPath = path.join(targetDir, '.pawthyrc');
        await fs.writeFile(configPath, JSON.stringify(projectConfig, null, 2));
        console.log(chalk.green(`\n✅ Project initialized! Configuration saved to ${configPath}`));
      } catch (error: unknown) {
        if (error instanceof PawthyCliError) {
          throw error;
        }
        throw new PawthyCliError(
          formatApiError(error, {
            action: 'fetch data',
            correlationId: correlation.commandId,
          }),
          1,
          { cause: error }
        );
      }
    });
  });
