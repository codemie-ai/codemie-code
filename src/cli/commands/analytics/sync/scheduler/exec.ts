/** The OS command helpers every platform's scheduler code shares. */

import type { ExecResult } from '@/utils/exec.js';

import type { SchedulerDeps } from './index.js';

export function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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
