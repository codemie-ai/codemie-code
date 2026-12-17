/**
 * Orca CLI runner: every Orca call goes through an `OrcaRunner` with a hard timeout.
 * The type is shared by the installer, the start-up offer and the command so tests can inject a fake.
 */
import { exec } from '@/utils/exec.js';

export interface OrcaRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type OrcaRunner = (args: string[]) => Promise<OrcaRunResult>;

/** Upper bound for one Orca call when the caller does not pick one. */
export const DEFAULT_ORCA_TIMEOUT_MS = 10_000;

/** After SIGTERM on timeout, SIGKILL the child following this pause. */
const KILL_GRACE_MS = 500;

/**
 * Build a runner that executes `cmd` with the given arguments.
 * A call that outlives `timeoutMs` is killed (SIGTERM, then SIGKILL) and the promise rejects;
 * a non-zero exit resolves with its code.
 */
export function createRunner(cmd: string, timeoutMs: number = DEFAULT_ORCA_TIMEOUT_MS): OrcaRunner {
  return async (args) => {
    const { code, stdout, stderr } = await exec(cmd, args, {
      timeout: timeoutMs,
      closeStdin: true,
      killGraceMs: KILL_GRACE_MS,
    });
    return { code, stdout, stderr };
  };
}
