import chalk from 'chalk';
import { buildSingleChoiceRow, buildTopLine } from '../shared/selection/ui.js';
import { ANSI, KEY } from '../shared/selection/constants.js';
import { COLOR } from '../shared/constants.js';
import type { ProfileInfo } from './display.js';

export interface ProfileSelectionUIOptions {
  message: string;
  profiles: ProfileInfo[];
  cursorIndex: number;
}

function buildProfileSelectionRow(
  profileInfo: ProfileInfo,
  isCursor: boolean
): string {
  const isActive = profileInfo.active;
  const providerInfo = chalk.dim(`(${profileInfo.profile.provider || 'N/A'})`);
  const sourceIndicator = profileInfo.source === 'local'
    ? chalk.yellow(' [Local]')
    : chalk.cyan(' [Global]');
  const displayName = isActive
    ? chalk.green.bold(profileInfo.name)
    : chalk.white(profileInfo.name);

  return buildSingleChoiceRow({
    label: `${displayName} ${providerInfo}${sourceIndicator}`,
    isCursor,
    isSelected: isActive,
    formatLabel: value => value,
    formatSelectedMarker: marker => chalk.green(marker),
    formatUnselectedMarker: marker => chalk.white(marker),
  });
}

export function renderProfileSelectionUI({
  message,
  profiles,
  cursorIndex,
}: ProfileSelectionUIOptions): string {
  let output = ANSI.CURSOR_HOME_CLEAR;

  output += buildTopLine();
  output += chalk.rgb(COLOR.PURPLE.r, COLOR.PURPLE.g, COLOR.PURPLE.b).bold('Profiles') + '\n\n';
  output += chalk.dim(message) + '\n\n';

  profiles.forEach((profile, index) => {
    output += buildProfileSelectionRow(profile, index === cursorIndex) + '\n';
  });

  output += '\n';
  output += chalk.dim('↑↓ to Navigate • Enter to Confirm • Esc to Cancel\n');

  return output;
}

export async function promptProfileSelectionCustom(message: string, profiles: ProfileInfo[]): Promise<string> {
  return (await promptProfileRow(message, profiles)).name;
}

/** Interactive profile list shared by `codemie profile switch` and the agent launch prompt. */
export async function promptProfileRow(message: string, profiles: ProfileInfo[]): Promise<ProfileInfo> {
  let cursorIndex = Math.max(0, profiles.findIndex(profile => profile.active));
  if (cursorIndex < 0) {
    cursorIndex = 0;
  }

  function render(): void {
    process.stdout.write(renderProfileSelectionUI({ message, profiles, cursorIndex }));
  }

  return new Promise<ProfileInfo>((resolve, reject) => {
    let keepAliveTimer: NodeJS.Timeout | null = null;

    function cleanup(): void {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }

      process.stdin.removeAllListeners('data');
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      process.stdin.pause();
      process.stdout.write(ANSI.CURSOR_HOME_CLEAR);
    }

    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', (key: string) => {
      switch (key) {
        case KEY.ARROW_UP:
          cursorIndex = Math.max(0, cursorIndex - 1);
          render();
          break;
        case KEY.ARROW_DOWN:
          cursorIndex = Math.min(profiles.length - 1, cursorIndex + 1);
          render();
          break;
        case KEY.ENTER:
        case KEY.NEWLINE:
          cleanup();
          resolve(profiles[cursorIndex]);
          break;
        case KEY.ESC:
        case KEY.CTRL_C:
          cleanup();
          reject(new Error('Profile selection cancelled.'));
          break;
        default:
          break;
      }
    });

    keepAliveTimer = setInterval(() => {}, 1000);
    render();
  });
}

