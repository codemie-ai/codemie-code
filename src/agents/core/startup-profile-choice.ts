/**
 * Startup profile choice: when a global profile is configured and the nearest local `.codemie`
 * config defines profiles, warn that they exist and (where prompting is possible) let the user
 * pick, for this run only, between the global profile and the local ones. Nothing is persisted.
 */

import chalk from 'chalk';
import { ConfigLoader } from '@/utils/config.js';
import { logger } from '@/utils/logger.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { renderProfileSelectionUI } from '@/cli/commands/profile/index.js';
import type { ProfileInfo } from '@/cli/commands/profile/display.js';
import { ANSI, KEY } from '@/cli/commands/shared/selection/constants.js';

export interface StartupProfileChoice {
  name?: string;
  ignoreLocalProfile?: boolean;
}

/** The terminal pieces the keypress loop touches, injectable for tests. */
export interface StartupPromptIO {
  stdin: Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'resume' | 'pause' | 'setEncoding' | 'on' | 'removeListener'>;
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  exit: (code: number) => never;
}

export interface StartupProfileChoiceDeps {
  prompt?: (message: string, rows: ProfileInfo[]) => Promise<ProfileInfo>;
  writeStderr?: (text: string) => void;
}

export async function chooseStartupProfile(
  configDir: string,
  opts: { canPrompt: boolean },
  deps: StartupProfileChoiceDeps = {}
): Promise<StartupProfileChoice> {
  let localRows: ProfileInfo[];
  let globalName: string | undefined;
  let globalProfile: ProfileInfo['profile'] | undefined;
  try {
    localRows = (await ConfigLoader.listProfiles(configDir)).filter(row => row.source === 'local');
    if (localRows.length === 0) return {};
    const globalConfig = await ConfigLoader.loadMultiProviderConfig();
    globalName = globalConfig.activeProfile;
    globalProfile = globalName ? globalConfig.profiles[globalName] : undefined;
  } catch (error) {
    // The choice is advisory: the normal config load that follows reports any real config problem.
    logger.debug('[startup-profile-choice] config read failed, skipping the choice', error);
    return {};
  }
  if (!globalName || !globalProfile) return {};

  const localNames = localRows.map(row => sanitizeDisplayText(row.name)).join(', ');
  const message =
    `Local profile(s) available in this project: ${localNames}. ` +
    `The global profile is "${sanitizeDisplayText(globalName)}"; a local active profile in this project may take precedence.`;
  const writeStderr = deps.writeStderr ?? ((text: string) => { process.stderr.write(text); });
  try {
    writeStderr(chalk.yellow(`⚠️  ${message}`) + '\n');
  } catch {
    // A closed stderr must not stop the launch.
  }

  if (!opts.canPrompt) return {};

  const globalRow: ProfileInfo = {
    name: `Continue with ${sanitizeDisplayText(globalName)}`,
    active: true,
    profile: globalProfile,
    source: 'global'
  };
  // Rows show sanitized names; the real name is kept aside for the selection.
  const realNames = new Map<ProfileInfo, string>();
  const rows: ProfileInfo[] = [globalRow, ...localRows.map(row => {
    const display: ProfileInfo = { ...row, name: sanitizeDisplayText(row.name), active: false, source: 'local' as const };
    realNames.set(display, row.name);
    return display;
  })];

  const picked = await (deps.prompt ?? promptStartupProfile)(message, rows);
  return picked === globalRow ? { name: globalName, ignoreLocalProfile: true } : { name: realNames.get(picked) ?? picked.name };
}

/** Up/Down move, Enter confirms, Esc/Ctrl-C exits 130; the cursor starts on the preselected row. */
export function promptStartupProfile(
  message: string,
  rows: ProfileInfo[],
  io: StartupPromptIO = { stdin: process.stdin, stdout: process.stdout, exit: process.exit }
): Promise<ProfileInfo> {
  let cursorIndex = Math.max(0, rows.findIndex(row => row.active));
  const render = (): void => {
    io.stdout.write(renderProfileSelectionUI({ message, profiles: rows, cursorIndex }));
  };

  return new Promise(resolve => {
    const restore = (): void => {
      io.stdin.removeListener('data', onData);
      if (io.stdin.isTTY) io.stdin.setRawMode(false);
      io.stdin.pause();
      io.stdout.write(ANSI.CURSOR_HOME_CLEAR);
    };

    function onData(key: string): void {
      switch (key) {
        case KEY.ARROW_UP:
          cursorIndex = Math.max(0, cursorIndex - 1);
          render();
          break;
        case KEY.ARROW_DOWN:
          cursorIndex = Math.min(rows.length - 1, cursorIndex + 1);
          render();
          break;
        case KEY.ENTER:
        case KEY.NEWLINE:
          restore();
          resolve(rows[cursorIndex]);
          break;
        case KEY.ESC:
        case KEY.CTRL_C:
          restore();
          io.stdout.write('\n');
          io.exit(130);
          break;
        default:
          break;
      }
    }

    io.stdin.resume();
    if (io.stdin.isTTY) io.stdin.setRawMode(true);
    io.stdin.setEncoding('utf8');
    io.stdin.on('data', onData);
    render();
  });
}
