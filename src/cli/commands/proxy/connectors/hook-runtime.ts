/**
 * What a client's hook runs with: the Node binary its command names and the environment its entry carries.
 */

export interface HookRuntime {
  /** The absolute Node binary the hook command runs. */
  node: string;
  /** Variables the hook entry sets for the hook process; empty sets none. */
  env: Record<string, string>;
}

/** The runtime of this process: its own Node binary and no environment of its own. */
export function processHookRuntime(): HookRuntime {
  return { node: process.execPath, env: {} };
}
