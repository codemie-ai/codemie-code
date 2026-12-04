/**
 * Launch-time offer to run an agent with a global profile instead of the repository's local one.
 *
 * When the profile a launch would use is defined in the repository's `.codemie` config file, the
 * user may not realise it: this module tells them, and in a terminal lets them pick a global
 * profile instead. It only reads config and returns the choice; the caller applies it, and
 * nothing is saved.
 */
import chalk from 'chalk';
import { ConfigLoader } from '@/utils/config.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';

/** A line of the choice list; `value` is the global profile name, or undefined to keep the local profile. */
export interface GlobalProfileChoice {
  name: string;
  value: string | undefined;
}

export interface GlobalProfileOfferDeps {
  /** Shows the choices and returns the picked value. Defaults to an inquirer list. */
  prompt?: (items: GlobalProfileChoice[]) => Promise<string | undefined>;
  writeStderr?: (text: string) => void;
}

/** Stands in for "keep the local profile" inside inquirer, which cannot return an undefined value. */
const KEEP_LOCAL = Symbol('keep-local-profile');

function writeStderrSafely(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    // A closed stderr (EPIPE) must never fail the launch.
  }
}

/**
 * Ask which profile to launch with, using an inquirer list. Ctrl-C ends the launch with exit
 * code 130: inquirer re-raises SIGINT instead of rejecting, so a SIGINT listener owns it for
 * the duration of the prompt.
 */
async function promptWithInquirer(items: GlobalProfileChoice[]): Promise<string | undefined> {
  const { default: inquirer } = await import('inquirer');
  const onSigint = (): void => {
    process.stderr.write('\n');
    process.exit(130);
  };
  process.on('SIGINT', onSigint);
  // Signal handles do not keep the event loop alive, so a ref'd timer stops the process from
  // exiting with a wrong code while inquirer closes its input.
  const keepAlive = setInterval(() => undefined, 1 << 30);
  try {
    const { profile } = await inquirer.prompt([
      {
        type: 'list',
        name: 'profile',
        message: 'Which profile do you want to use?',
        choices: items.map((item) => ({ name: item.name, value: item.value ?? KEEP_LOCAL })),
        default: KEEP_LOCAL,
        pageSize: 15,
      },
    ]) as { profile: string | typeof KEEP_LOCAL };
    return profile === KEEP_LOCAL ? undefined : profile;
  } finally {
    clearInterval(keepAlive);
    process.off('SIGINT', onSigint);
  }
}

/**
 * Warn that a local profile is in effect and, in a terminal with global profiles available,
 * offer to use one of them instead.
 *
 * @returns The global profile name the user picked. `undefined` means launch with the local
 *   profile: the user kept it, no local profile is in effect, or no prompt was possible.
 */
export async function offerGlobalProfileInsteadOfLocal(
  args: { configDir: string; canPrompt: boolean },
  deps: GlobalProfileOfferDeps = {}
): Promise<string | undefined> {
  const localName = await ConfigLoader.getLocalProfileInUse(args.configDir);
  if (!localName) return undefined;

  const writeStderr = deps.writeStderr ?? writeStderrSafely;
  const shownLocalName = sanitizeDisplayText(localName);

  if (!args.canPrompt) {
    writeStderr(chalk.yellow(
      `⚠️  Using local profile "${shownLocalName}" [Local] from this repository's .codemie config. `
      + 'Pass --profile <name> to use a global profile instead.\n'
    ));
    return undefined;
  }

  const globalNames = Object.keys((await ConfigLoader.loadMultiProviderConfig()).profiles ?? {});
  if (globalNames.length === 0) {
    writeStderr(chalk.yellow(
      `⚠️  Using local profile "${shownLocalName}" [Local] from this repository's .codemie config; no global profile is configured.\n`
    ));
    return undefined;
  }

  writeStderr(chalk.yellow(`⚠️  This repository's .codemie config defines the profile "${shownLocalName}" [Local].\n`));
  const items: GlobalProfileChoice[] = [
    { name: `Keep "${shownLocalName}" [Local]`, value: undefined },
    ...globalNames.map((name) => ({ name: `${sanitizeDisplayText(name)} [Global]`, value: name })),
  ];
  return (deps.prompt ?? promptWithInquirer)(items);
}
