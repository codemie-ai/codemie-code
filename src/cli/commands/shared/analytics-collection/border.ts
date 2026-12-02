/**
 * The border reader of the local analytics mode: the facts that put a machine on the backend side — the profiles of
 * the global CLI config and the client configs connected to a CodeMie project — and the two rules over them. `sync
 * install` and `sync uninstall` use `installKeepsProject`; the one-time switch of a scheduled run uses `switchMayTry`.
 */
import { readFile } from 'node:fs/promises';
import { ConfigLoader } from '@/utils/config.js';
import { SyncConfigError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import type { SyncSettings } from '../../analytics/sync/types.js';

/** What decides the side of the border a machine is on, as `readBorderFacts` read it. */
export interface BorderFacts {
  /** The sync settings hold `local: true`. */
  local: boolean;
  /** The names of the profiles in the global CLI config (a legacy single-provider config counts as one). */
  profiles: string[];
  /**
   * The labels of the clients connected to a CodeMie project; a client whose connected check errored counts as
   * connected. Empty when local. On a machine that holds a trace of the local mode the hook-based connectors are left
   * out: there they are the local install's own entries.
   */
  connectors: string[];
}

/** Throws when the global CLI config exists and does not parse: such a file is not "no profile". */
async function assertGlobalConfigParses(): Promise<void> {
  const path = getCodemiePath('codemie-cli.config.json');
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SyncConfigError(`The CodeMie CLI config at ${path} cannot be read: ${(error as Error).message}`);
  }
  try {
    JSON.parse(raw);
  } catch {
    throw new SyncConfigError(`The CodeMie CLI config at ${path} is not valid JSON.`);
  }
}

/**
 * Reads the facts of this machine's border given the settings already installed (`null` for none or unreadable).
 * Reads no connector when the settings say local. On a machine whose settings do not say local (removed, or not
 * loaded) and that still holds a trace of the local mode (`hasLocalModeTrace()`), a hook-based connector — Claude
 * Code, Copilot CLI, Copilot Chat, the clients the local install writes — is that install's own entry and no project
 * connection: `sync install` turns the mode on again there and `sync uninstall` runs the local teardown. Throws a
 * `SyncConfigError` when the global CLI config exists and cannot be read or does not parse; reading the connectors
 * never throws.
 */
export async function readBorderFacts(previous: SyncSettings | null): Promise<BorderFacts> {
  const local = previous?.local === true;
  await assertGlobalConfigParses();
  const profiles = Object.keys((await ConfigLoader.loadMultiProviderConfig()).profiles);
  if (local) return { local, profiles, connectors: [] };
  const { readClientTargetStates } = await import('../../proxy/client-targets.js');
  const states = await readClientTargetStates();
  const { hasLocalModeTrace } = await import('./local.js');
  const localTrace = await hasLocalModeTrace();
  const connectors = states
    .filter((state) => state.connected || state.error !== undefined)
    .filter((state) => !(localTrace && state.target.readHookInstall !== undefined))
    .map((state) => state.target.label);
  return { local, profiles, connectors };
}

/** `sync install` / `sync uninstall` keep the project connection: a connected client on a machine not local. */
export function installKeepsProject(facts: BorderFacts): boolean {
  return !facts.local && facts.connectors.length > 0;
}

/** The one-time switch may try: a machine not local with no profile and no connected client. */
export function switchMayTry(facts: BorderFacts): boolean {
  return !facts.local && facts.profiles.length === 0 && facts.connectors.length === 0;
}
