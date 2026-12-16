/** The OS command helpers every platform's scheduler code shares. */

import type { ExecResult } from '@/utils/exec.js';

import type { SchedulerDeps } from './index.js';

/** What an OS command printed: its stderr, or its stdout when stderr is empty. Never throws. */
export function commandOutput(result: ExecResult): string {
  return result.stderr || result.stdout;
}

/** Run an OS command and report whether it exited 0; a spawn failure counts as "no". */
export async function succeeded(deps: SchedulerDeps, command: string, args: string[]): Promise<boolean> {
  try {
    return (await deps.exec(command, args)).code === 0;
  } catch {
    return false;
  }
}

/** An OS command's outcome: `ok` when it exited 0, else `reason` — what it printed, `exited with code <n>` when it
 * printed nothing, or the message of a spawn failure. */
export type Attempt = { ok: true } | { ok: false; reason: string };

/** Run an OS command keeping why it failed. Never throws. */
export async function attempt(deps: SchedulerDeps, command: string, args: string[]): Promise<Attempt> {
  try {
    const result = await deps.exec(command, args);
    if (result.code === 0) return { ok: true };
    const output = commandOutput(result);
    return { ok: false, reason: output.trim() === '' ? `exited with code ${result.code}` : output };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
