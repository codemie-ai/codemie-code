/** The OS command helpers every platform's scheduler code shares. */

import type { ExecOptions, ExecResult } from '@/utils/exec.js';

import type { SchedulerDeps } from './index.js';

/** What an OS command printed: its stderr, or its stdout when stderr is empty. Never throws. */
export function commandOutput(result: ExecResult): string {
  return result.stderr || result.stdout;
}

/** Run an OS command and report whether it exited 0; a spawn failure (a timeout of `options` included) counts as "no". */
export async function succeeded(deps: SchedulerDeps, command: string, args: string[], options?: ExecOptions): Promise<boolean> {
  try {
    return (await deps.exec(command, args, options)).code === 0;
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

/** The bound of a job-state query: below the 7 s deadline of `codemie analytics health`. */
export const QUERY_TIMEOUT_MS = 3000;
export const QUERY_OPTIONS = { timeout: QUERY_TIMEOUT_MS, closeStdin: true, killGraceMs: 500 };

/** The options of a probe bounded to `timeoutMs`, stdin closed; none (unbounded, as before) without a bound. */
export function boundedOptions(timeoutMs?: number): ExecOptions | undefined {
  return timeoutMs === undefined ? undefined : { timeout: Math.max(1, timeoutMs), closeStdin: true, killGraceMs: 500 };
}

/** Whether an `exec` rejection is the timeout of the call. */
export function isTimeout(err: unknown): boolean {
  return err instanceof Error && /timed out/i.test(err.message);
}
