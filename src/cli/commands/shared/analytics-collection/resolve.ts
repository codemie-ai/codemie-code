/**
 * The resolvers of the collection mode: the only places that decide which `AnalyticsCollection` a process runs.
 * A machine is in the local mode when its sync settings hold `local: true`; `sync install` turns it on for a machine
 * with no client connected to a CodeMie project (`border.ts`), and a scheduled run
 * turns it on once for an install made before the local mode (`local-switch.ts`).
 */
import { ConfigurationError, SyncConfigError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { getSyncSettingsPath, loadSyncSettings, readSyncSettingsRaw } from '../../analytics/sync/config-store.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { SessionProxyPolicy } from '@/agents/core/collection-policy.js';
import { backendCollection } from './backend.js';
import { destinationFromEnv } from './destination.js';
import type { AnalyticsCollection } from './types.js';

/** The local collection, loaded only on a machine that runs it. */
async function local(settings: SyncSettings | null): Promise<AnalyticsCollection> {
  return (await import('./local.js')).localCollection(settings);
}

/**
 * The local collection for the install of a machine not local yet: the sync settings file absent, or loaded with no
 * `local: true` — its plan stands down when no client could be set up. A file that exists and does not load, or that
 * cannot be read, keeps the failing plan: the machine may be local, and the failure restores the file as it was. The
 * read's error is not lost: the plan's settings step reads the file again and fails the install with it.
 */
async function localForInstall(previous: SyncSettings | null): Promise<AnalyticsCollection> {
  const collection = await local(previous);
  if (previous === null && (await readSyncSettingsRaw().catch(() => undefined)) !== null) return collection;
  return { ...collection, install: (await import('./local-install.js')).standingDownLocalInstallPlan };
}

/**
 * The collection the sync settings choose: the local one when they hold `local: true`, else the backend one. Settings
 * that exist and do not load get what `unloaded` answers, the backend collection when it answers `null`.
 */
async function collectionOf(unloaded: () => Promise<AnalyticsCollection | null>): Promise<AnalyticsCollection> {
  let settings: SyncSettings | null;
  try {
    settings = await loadSyncSettings();
  } catch (error) {
    const answer = await unloaded();
    if (answer !== null) return answer;
    logger.debug(
      '[analytics-collection] sync settings not loaded; the backend collection runs',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return backendCollection();
  }
  return settings?.local === true ? local(settings) : backendCollection();
}

/**
 * The collection of this machine, for every command and hook but `sync install`: the local one when the sync settings
 * hold `local: true`, else the backend one — settings that do not load included. Reads no credentials and no daemon
 * state.
 */
export async function resolveCollection(): Promise<AnalyticsCollection> {
  const collection = await collectionOf(async () => null);
  const launch = destinationFromEnv(process.env);
  if (launch === null) return collection;
  // A JWT launch's do-not-send destination answers under the collection's own policy: nothing is collected for it, so
  // there is no session to "always track" and no gate of the always-tracked policy to run.
  if (launch.source === 'none') return { ...collection, destination: async () => launch };
  // The launch's own destination answers, under the policy that always tracks it: no daemon state is read for it.
  return { ...collection, destination: async () => launch, hookPolicy: () => new SessionProxyPolicy() };
}

/** The backend collection with every command a guard decides refused: settings that do not load on a local machine. */
function unreadableSettingsCollection(): AnalyticsCollection {
  const refusal = () =>
    new ConfigurationError(
      `The sync settings at ${getSyncSettingsPath()} cannot be read, and this machine runs the local analytics ` +
        'mode of `codemie analytics sync`. Mend or remove the file and run `codemie analytics sync install` again.'
    );
  return {
    ...backendCollection(),
    guardProxyCommand: () => {
      throw refusal();
    },
    beforeConnect: async () => {
      throw refusal();
    },
    daemon: {
      start: async () => {
        throw refusal();
      },
      restart: async () => {
        throw refusal();
      },
    },
  };
}

/**
 * The collection that decides `proxy connect` (its `beforeConnect`) and `disconnect` (its `guardProxyCommand`) and runs
 * `proxy start` / `restart` (its `daemon`): settings that load — what `resolveCollection()` answers; settings that
 * exist and do not load — on a machine with a trace of the local mode (`hasLocalModeTrace()`), a collection that
 * refuses every such command with a `ConfigurationError` naming the file, else the backend collection.
 */
export async function resolveGuardCollection(): Promise<AnalyticsCollection> {
  return collectionOf(async () => {
    const { hasLocalModeTrace } = await import('./local.js');
    return (await hasLocalModeTrace()) ? unreadableSettingsCollection() : null;
  });
}

/**
 * The collection `sync install` installs, given the settings already installed (`null` for none or unreadable), the
 * note that says why the local mode stays off, and the line that says the local mode was turned on over a CLI profile.
 * The border reader (`border.ts`) decides: a client connected to a CodeMie project on a machine not local keeps the
 * backend collection; else the local one. Throws a `SyncConfigError` when the global CLI config exists and cannot be
 * read or does not parse.
 */
export async function resolveInstallCollection(
  previous: SyncSettings | null
): Promise<{ collection: AnalyticsCollection; note?: string; profileLine?: string }> {
  const { readBorderFacts, installKeepsProject } = await import('./border.js');
  const facts = await readBorderFacts(previous);
  if (installKeepsProject(facts)) {
    return {
      collection: backendCollection(),
      note:
        'Local analytics mode not turned on: this machine is connected to a CodeMie project ' +
        `(${facts.connectors.join(', ')}). To turn it on, run \`codemie proxy disconnect\`, then this command again.`,
    };
  }
  if (facts.local) return { collection: await local(previous) };
  return {
    collection: await localForInstall(previous),
    ...(facts.profiles.length > 0 && {
      profileLine:
        'Local analytics mode turned on: sessions are now gathered into the local folder; earlier versions installed ' +
        'the report job only on a machine with a CodeMie CLI profile. To go back, run `codemie analytics sync uninstall`.',
    }),
  };
}

/**
 * The collection `sync uninstall` tears down. In order: sync settings that do not load — the backend collection, and
 * the uninstall stops on the file itself; settings with `local: true` — the local collection; a global CLI config that
 * cannot be read or does not parse — the backend collection; a connected client (`installKeepsProject`) — the backend
 * collection; a trace of the local mode's own (a daemon state that says `local`, the local spool, the
 * exclusion marks) — the local collection, whatever the settings hold; else the backend collection.
 */
export async function resolveUninstallCollection(): Promise<AnalyticsCollection> {
  let settings: SyncSettings | null;
  try {
    settings = await loadSyncSettings();
  } catch (error) {
    logger.debug(
      '[analytics-collection] sync settings not loaded; the backend collection runs',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return backendCollection();
  }
  if (settings?.local === true) return local(settings);
  const { readBorderFacts, installKeepsProject } = await import('./border.js');
  let facts: Awaited<ReturnType<typeof readBorderFacts>>;
  try {
    facts = await readBorderFacts(settings);
  } catch (error) {
    if (!(error instanceof SyncConfigError)) throw error;
    logger.debug(
      '[analytics-collection] the CLI config not read; the backend collection runs',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return backendCollection();
  }
  if (installKeepsProject(facts)) return backendCollection();
  const { hasLocalModeTrace } = await import('./local.js');
  return (await hasLocalModeTrace()) ? local(settings) : backendCollection();
}
