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
import { promptProfileRow } from '@/cli/commands/profile/selection.js';
import type { ProfileInfo } from '@/cli/commands/profile/display.js';
import type { ProviderProfile } from '@/env/types.js';

export interface GlobalProfileOfferDeps {
  /** Shows the profile list and returns the picked row. Defaults to the list used by `codemie profile switch`. */
  prompt?: (message: string, profiles: ProfileInfo[]) => Promise<ProfileInfo>;
  writeStderr?: (text: string) => void;
}

function writeStderrSafely(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    // A closed stderr (EPIPE) must never fail the launch.
  }
}

/**
 * Ask which profile to launch with, using the same list as `codemie profile switch`. Esc or
 * Ctrl-C ends the launch with exit code 130.
 */
async function promptWithProfileList(message: string, profiles: ProfileInfo[]): Promise<ProfileInfo> {
  try {
    return await promptProfileRow(message, profiles);
  } catch {
    process.stderr.write('\n');
    process.exit(130);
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

  const globalProfiles = (await ConfigLoader.loadMultiProviderConfig()).profiles ?? {};
  const globalNames = Object.keys(globalProfiles);
  if (globalNames.length === 0) {
    writeStderr(chalk.yellow(
      `⚠️  Using local profile "${shownLocalName}" [Local] from this repository's .codemie config; no global profile is configured.\n`
    ));
    return undefined;
  }

  const localEntry = (await ConfigLoader.listProfiles(args.configDir))
    .find((entry) => entry.source === 'local' && entry.name === localName);
  const localProfile = localEntry?.profile ?? ({ name: localName } as ProviderProfile);
  const rows: ProfileInfo[] = [
    { name: shownLocalName, active: true, profile: localProfile, source: 'local' },
    ...globalNames.map((name) => ({
      name: sanitizeDisplayText(name),
      active: false,
      profile: globalProfiles[name],
      source: 'global' as const,
    })),
  ];
  const message = chalk.yellow(`⚠ This repository's .codemie config selects the local profile "${shownLocalName}".`)
    + '\n' + chalk.dim('Choose the profile for this run (nothing is saved):');
  const picked = await (deps.prompt ?? promptWithProfileList)(message, rows);
  if (picked.source === 'local') return undefined;
  return globalNames.find((name) => sanitizeDisplayText(name) === picked.name);
}
