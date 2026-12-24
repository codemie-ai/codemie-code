import { Command } from 'commander';
import { installSystemProxyDispatcherLazily } from '../utils/lazy-system-proxy.js';
import { createHookCommand } from './commands/hook/command.js';

/**
 * The root program for a `codemie hook` run: the hook command alone, under the same root name and positional-options
 * setting as the full program (program.ts), so argv parses and the command's help reads the same.
 *
 * The provider and framework plugin registrations program.ts imports for their side effects need no import here: the
 * hook command's own module graph reaches both (guarded by a test), so they are registered when it loads.
 */
export function createHookProgram(): Command {
  return new Command().enablePositionalOptions().name('codemie').addCommand(createHookCommand());
}

/**
 * Runs `codemie hook` without building the command tree. What main.ts does before parsing is the same here, minus what
 * a hook never does: the pending-notice print skips `hook`, and `--task` and the bare-`codemie` help are not hook runs.
 */
export async function runHookEntry(argv: string[]): Promise<void> {
  installSystemProxyDispatcherLazily();
  await createHookProgram().parseAsync(argv);
}
