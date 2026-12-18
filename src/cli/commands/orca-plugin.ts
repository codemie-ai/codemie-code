/**
 * `codemie orca-plugin install | update | status`: manage the bundled Orca plugin.
 * Also the single entry behind scripts/orca-plugin.mjs (`runOrcaPluginCli`), so the consent flow exists once.
 */
import { Command, CommanderError } from 'commander';
import { detectOrca } from '@/utils/orca-plugin/detect.js';
import { runInstaller, type InstallerAction, type InstallerDeps } from '@/utils/orca-plugin/installer.js';
import { createRunner } from '@/utils/orca-plugin/runner.js';
import { canPromptUser } from '@/utils/interactive.js';

/** Builds the installer's dependencies; tests and the launcher may inject their own. */
export type InstallerDepsFactory = () => Promise<InstallerDeps>;

const ACTIONS: Record<InstallerAction, string> = {
  install: 'Install the bundled codemie-budget plugin into Orca',
  update: 'Update the registered codemie-budget plugin to the bundled version',
  status: 'Show whether the plugin is installed and up to date (read-only)',
};

/** Real dependencies: detected Orca CLI, a TTY-only confirm prompt, stdout. */
export const defaultInstallerDeps: InstallerDepsFactory = async () => {
  const cmd = await detectOrca();
  return {
    runner: cmd ? createRunner(cmd) : null,
    isTTY: canPromptUser() && Boolean(process.stdout.isTTY),
    write: (text) => {
      process.stdout.write(text);
    },
    confirm: async (question) => {
      const inquirer = (await import('inquirer')).default;
      const { confirm } = await inquirer.prompt([
        { type: 'confirm', name: 'confirm', message: question, default: false },
      ]);
      return Boolean(confirm);
    },
  };
};

function buildCommand(
  createDeps: InstallerDepsFactory,
  onExitCode: (code: number) => void,
): Command {
  const root = new Command('orca-plugin')
    .description('Install and update the bundled Orca plugin (codemie-budget)')
    .addHelpText('after', '\nSee also: codemie plugin (native CodeMie plugins, not Orca plugins)\n');

  for (const action of Object.keys(ACTIONS) as InstallerAction[]) {
    root.addCommand(
      new Command(action)
        .description(ACTIONS[action])
        .option('-y, --yes', 'Confirm source replacement only. Worker access requires separate approval.', false)
        .action(async (options: { yes?: boolean }) => {
          const deps = await createDeps();
          const result = await runInstaller({ action, yes: Boolean(options.yes), deps });
          onExitCode(result.exitCode);
        }),
    );
  }
  return root;
}

export function createOrcaPluginCommand(createDeps: InstallerDepsFactory = defaultInstallerDeps): Command {
  return buildCommand(createDeps, (code) => {
    if (code !== 0) process.exitCode = code;
  });
}

/**
 * Run the command from a bare argv (`['install', '--yes']`) and return the exit code.
 * Used by the standalone launcher; never calls process.exit.
 */
export async function runOrcaPluginCli(
  argv: string[],
  createDeps: InstallerDepsFactory = defaultInstallerDeps,
): Promise<number> {
  let code = 0;
  const root = buildCommand(createDeps, (c) => {
    code = c;
  });
  const throwOnExit = (cmd: Command): void => {
    cmd.exitOverride();
    cmd.commands.forEach(throwOnExit);
  };
  throwOnExit(root);
  try {
    await root.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    throw error;
  }
  return code;
}
