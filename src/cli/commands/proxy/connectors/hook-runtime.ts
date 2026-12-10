/**
 * What a client's hook of the local folder runs with. The Copilot CLI and Copilot Chat hooks record the Node by its
 * absolute path (a scheduled run has no Node on its `PATH`) and carry the environment themselves; Claude Code's hook
 * runs the command this CLI resolves for itself — a `codemie` shim, or a Node and its script — and takes the
 * environment from its settings.
 */
import { isAbsolute, join } from 'node:path';
import { codemieHomeEnv } from '@/cli/commands/shared/analytics-collection/codemie-home-env.js';
import { ConfigurationError } from '@/utils/errors.js';
import { getDirname } from '@/utils/paths.js';
import { getCommandPath } from '@/utils/processes.js';

/** The `bin/codemie.js` of the running CLI: the script the Copilot hooks run and the doctor compares them with. */
export function cliEntryScript(): string {
  // dist/cli/commands/proxy/connectors/hook-runtime.js -> ../../../../../bin/codemie.js (repo root's bin/)
  return join(getDirname(import.meta.url), '../../../../../bin/codemie.js');
}

export interface HookRuntime {
  /** The absolute Node binary the hook command runs. */
  node: string;
  /** Variables the hook sets for its process; empty sets none. */
  env: Record<string, string>;
}

/** The absolute Node `PATH` names, else the Node this process runs on. */
async function recordedNode(): Promise<string> {
  const found = await getCommandPath('node').catch(() => null);
  return found && isAbsolute(found) ? found : process.execPath;
}

/** The runtime of the local folder's hooks and job: the recorded Node and `CODEMIE_HOME` when set. */
export async function localHookRuntime(): Promise<HookRuntime> {
  const env = codemieHomeEnv();
  return { node: await recordedNode(), env };
}

/**
 * The variables `runtime` sets, to write into Claude Code's settings `env`; throws when the settings already set one
 * of them to another value.
 */
export function runtimeEnvFor(existingEnv: Record<string, string>, runtime: HookRuntime | undefined): Record<string, string> {
  const runtimeEnv = runtime?.env ?? {};
  const runtimeConflicts = Object.keys(runtimeEnv).filter(
    (key) => existingEnv[key] !== undefined && existingEnv[key] !== runtimeEnv[key]
  );
  if (runtimeConflicts.length > 0) {
    throw new ConfigurationError(`Claude Code settings already set ${runtimeConflicts.join(', ')} to another value`);
  }
  return runtimeEnv;
}
