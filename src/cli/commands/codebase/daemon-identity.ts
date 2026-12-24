import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import { isAbsolute, join } from 'node:path';
import { exec } from '../../../utils/exec.js';
import { isProcessAlive } from '../../../utils/processes.js';

export const DAEMON_SCRIPT = 'codebase-memory-ui-daemon.js';
export const STATE_FILE_FLAG = '--state-file';

/** `foreign`: established not to be this state's daemon. `unknown`: cannot tell, so never signal. */
export type DaemonVerdict = 'dead' | 'foreign' | 'daemon' | 'unknown';

// Same margin as the proxy daemon's before-boot rule.
const BOOT_SKEW_MARGIN_MS = 60_000;

// A string from `ps` or Windows, an argv from `/proc`.
type CommandLine = string | string[];

async function queryCommandLine(pid: number): Promise<CommandLine> {
  if (process.platform === 'linux') {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf-8');
    return raw.split('\0').filter((arg) => arg !== '');
  }

  const result = process.platform === 'win32'
    ? await exec(
        join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
          '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); ' +
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
        ],
        { shell: false, timeout: 10000 }
      )
    // A UTF-8 locale keeps `ps` from escaping non-ASCII paths.
    : await exec('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
        shell: false,
        timeout: 1000,
        env: { LC_ALL: 'en_US.UTF-8' },
      });
  return result.code === 0 ? result.stdout.trim() : '';
}

/** The command line, or null when the system does not give one. */
async function readCommandLine(pid: number): Promise<CommandLine | null> {
  try {
    const line = await queryCommandLine(pid);
    // `ps` prints a parenthesised name, such as `(node)`, for a process whose arguments it cannot read.
    const hidden = typeof line === 'string' && /^\(.*\)$/.test(line);
    return line.length === 0 || hidden ? null : line;
  } catch {
    return null;
  }
}

function runsDaemonScript(line: CommandLine): boolean {
  if (Array.isArray(line)) {
    return line.some((arg) => arg.split(/[\\/]/).pop() === DAEMON_SCRIPT);
  }
  const name = DAEMON_SCRIPT.replaceAll('.', '\\.');
  return new RegExp(`(?:^|[\\\\/\\s"'])${name}(?=$|["'\\s])`).test(line);
}

function stateFileValue(line: CommandLine): string | undefined {
  if (Array.isArray(line)) {
    const flag = line.indexOf(STATE_FILE_FLAG);
    return flag < 0 ? undefined : line[flag + 1];
  }
  // The CLI passes the flag last, so the rest of the string is its value, spaces included.
  const match = new RegExp(`(?:^|[\\s"])${STATE_FILE_FLAG}(?:"?\\s+(.*))?$`).exec(line);
  return match?.[1]?.trim().replace(/^"(.*)"$/, '$1') || undefined;
}

async function compareStateFiles(value: string, stateFile: string): Promise<DaemonVerdict> {
  if (value === stateFile) return 'daemon';
  if (!isAbsolute(value)) return 'unknown';
  try {
    const [named, own] = await Promise.all([
      stat(value, { bigint: true }),
      stat(stateFile, { bigint: true }),
    ]);
    return named.dev === own.dev && named.ino === own.ino ? 'daemon' : 'foreign';
  } catch {
    return 'unknown';
  }
}

/** Whether the saved pid is the Codebase Memory UI daemon of `stateFile`, judged by its command line. */
export async function judgeDaemon(
  state: { pid: number; startedAt: string },
  stateFile: string
): Promise<DaemonVerdict> {
  if (!isProcessAlive(state.pid)) return 'dead';
  // A process recorded before this boot cannot have survived it.
  if (Date.parse(state.startedAt) < Date.now() - os.uptime() * 1000 - BOOT_SKEW_MARGIN_MS) return 'dead';

  const line = await readCommandLine(state.pid);
  if (line === null) return isProcessAlive(state.pid) ? 'unknown' : 'dead';
  if (!runsDaemonScript(line)) return 'foreign';

  const value = stateFileValue(line);
  return value === undefined ? 'unknown' : compareStateFiles(value, stateFile);
}

export function unverifiedMessage(pid: number, stateFile: string): string {
  return `Cannot verify that pid ${pid} is the Codebase Memory UI, so no signal was sent. ` +
    `Check that process: if it is not the UI, delete ${stateFile}; ` +
    `if it is the UI, end it, then delete ${stateFile}.`;
}
