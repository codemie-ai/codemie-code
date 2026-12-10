/**
 * The notice a scheduled run's switch of the local folder leaves: one file in the CodeMie home, printed once on stderr
 * by the next `codemie` command run in a terminal and then removed. A hook, the scheduled run and a `--json` output
 * print none. Kept to `node:fs` and the paths module: the CLI entry imports it on every command.
 */
import { readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { getCodemiePath } from '@/utils/paths.js';
import { isScheduledSyncRun } from '@/utils/scheduled-run.js';

function noticePath(): string {
  return getCodemiePath('analytics-local-notice.txt');
}

/** Leaves the notice for the next command run in a terminal. */
export async function writeLocalNotice(line: string): Promise<void> {
  await writeFile(noticePath(), `${line}\n`, { mode: 0o600 });
}

/**
 * Prints the pending notice once on `stderr` and removes it, when `argv` is a command run in a terminal (`isTTY`):
 * not a hook, not the scheduled run, no `--json`. A notice that cannot be read or removed is left as it is.
 */
export function printLocalNotice(argv: readonly string[], stderr: { isTTY?: boolean; write(text: string): unknown }): void {
  if (!stderr.isTTY || argv[2] === 'hook' || argv.includes('--json') || isScheduledSyncRun([...argv])) return;
  let text: string;
  try {
    text = readFileSync(noticePath(), 'utf-8');
    rmSync(noticePath());
  } catch {
    return;
  }
  stderr.write(text);
}
