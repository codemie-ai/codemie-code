/**
 * The collection of a machine whose background destination is the local folder: no CodeMie backend; hooks spool
 * through the local proxy daemon, which moves every finished session into `~/.codemie/analytics/sessions`, and the
 * daily sync delivers the OTLP files of that folder beside the JSON report.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { excludedSessionsRoot } from '@/agents/core/analytics-exclusion-mark.js';
import { resolveMarkers } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { DEFAULT_DAEMON_PORT } from '../../proxy/connect-orchestrator.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { clearState, CONNECTION_FILE, readState, stopDaemon, type DaemonState } from '../../proxy/daemon-manager.js';
import { forgetStartFailure } from '../../proxy/daemon-process.js';
import { ensureLocalOtlpProxy, restartLocalDaemon, startLocalDaemon, startLogPath } from '../../proxy/local-daemon.js';
import { parsePortOption } from '../../proxy/start.js';
import type { AnalyticsIntake } from './destination.js';
import { LocalPolicy } from './local-policy.js';
import { withLocalSpool } from './local-spool.js';
import { readBackgroundChoice, storedDestinationPath } from './stored-destination.js';
import type { AnalyticsCollection } from './types.js';

/** The collections `localCollection` made: what `isLocalCollection` answers for. */
const made = new WeakSet<AnalyticsCollection>();

/** Whether `collection` is the local one, as `backgroundCollection()` answers it. */
export function isLocalCollection(collection: AnalyticsCollection): boolean {
  return made.has(collection);
}

/** Whether the machine's background collection is still the local one: asked again under the daemon lock. */
async function stillLocal(): Promise<boolean> {
  const { backgroundCollection } = await import('./resolve.js');
  return isLocalCollection(await backgroundCollection());
}

/** The local daemon's intake, from its state; `null` when the state is not a local daemon's. */
async function localIntake(): Promise<AnalyticsIntake | null> {
  const state = await readState();
  return state?.mode === 'local' ? { url: state.url, key: state.gatewayKey } : null;
}

function printRunning(state: DaemonState): void {
  console.log(`The local analytics proxy is running on ${state.url}.`);
}

/**
 * The leftovers of the local folder, inside one hold of the daemon lock: a daemon whose state says `local` stopped and
 * its state file removed, the half-done moves settled (a marker that cannot be is removed), the local spool, the
 * failed-start record and the start log removed (a record or log that cannot be removed is logged as a warning and the
 * teardown goes on). The analytics folder stays. Answers whether a local daemon state or
 * the local spool was there.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function removeLocalLeftovers(): Promise<boolean> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    let found = false;
    if ((await readState())?.mode === 'local') {
      found = true;
      await stopDaemon();
      await clearState();
    }
    await withLocalSpool(resolveMarkers);
    if (existsSync(localSpoolRoot())) found = true;
    await rm(localSpoolRoot(), { recursive: true, force: true });
    await forgetStartFailure();
    try {
      await rm(startLogPath(), { force: true });
    } catch (err) {
      logger.warn('[proxy-daemon] the start log was not removed', ...sanitizeLogArgs({ err: getErrorMessage(err) }));
    }
    return found;
  });
}

/** Removes the exclusion marks; answers whether there were any. */
async function removeExclusionMarks(): Promise<boolean> {
  const found = existsSync(excludedSessionsRoot());
  await rm(excludedSessionsRoot(), { recursive: true, force: true });
  return found;
}

/**
 * `sync uninstall` on a machine whose record is not the local folder: the leftovers of the local folder where they
 * exist, the command's own removal, the exclusion marks. The clients and the records are not touched.
 */
async function leftoversTeardown(removeInstall: () => Promise<void>): Promise<boolean> {
  const leftovers = await removeLocalLeftovers();
  await removeInstall();
  return (await removeExclusionMarks()) || leftovers;
}

/**
 * `sync uninstall` of the local folder. First every client of `LOCAL_CLIENTS` that holds CodeMie's entries is checked
 * (`unreadable`): one whose settings cannot be read or parsed stops it before anything is removed. Then: every such
 * client cleared, in order; the leftovers under the lock; the command's own removal of the job and the settings; the
 * exclusion marks; the local-folder record and a connection record beside it; and, under the lock again, a local daemon a hook started meanwhile with what it wrote.
 */
async function localTeardown(removeInstall: () => Promise<void>): Promise<boolean> {
  const { LOCAL_CLIENTS } = await import('./local-plan.js');
  const holding: typeof LOCAL_CLIENTS[number][] = [];
  for (const client of LOCAL_CLIENTS) {
    if (await client.hasEntries()) {
      await client.unreadable();
      holding.push(client);
    }
  }
  for (const client of holding) await client.remove();
  let tookAway = holding.length > 0;
  tookAway = (await removeLocalLeftovers()) || tookAway;
  await removeInstall();
  tookAway = (await removeExclusionMarks()) || tookAway;
  if ((await readBackgroundChoice()).kind === 'local-folder') {
    await rm(storedDestinationPath(), { force: true });
    tookAway = true;
  }
  if (existsSync(CONNECTION_FILE)) {
    await rm(CONNECTION_FILE, { force: true });
    tookAway = true;
  }
  await removeLocalLeftovers();
  return tookAway;
}

/** The teardown `sync uninstall` runs: the collection's own, else the removal of the local folder's leftovers. */
export async function uninstallTeardown(): Promise<(removeInstall: () => Promise<void>) => Promise<boolean>> {
  const { backgroundCollection } = await import('./resolve.js');
  return (await backgroundCollection()).teardown ?? leftoversTeardown;
}

/** The local collection. */
export function localCollection(): AnalyticsCollection {
  // One listing of the analytics folder per collection: its doctor rows and its session lines take the same one.
  let folder: Promise<Map<string, number> | null> | undefined;
  const listing = (): Promise<Map<string, number> | null> =>
    (folder ??= import('./local-lines.js').then(({ folderSessions }) => folderSessions()));
  const collection: AnalyticsCollection = {
    hookPolicy: () => new LocalPolicy(),
    destination: async () => null,
    noProjectDestination: 'The background destination is the local folder: the background proxy sends nothing to a CodeMie project.',
    launcher: () => ensureLocalOtlpProxy(stillLocal),
    intake: localIntake,
    statusLines: async (context) => (await import('./local-lines.js')).localStatusLines(context),
    doctorSections: async () => {
      const [{ localDoctorSections }, { createRealStatusDeps }] = await Promise.all([
        import('./local-lines.js'),
        import('../../analytics/sync/status.js'),
      ]);
      return localDoctorSections(createRealStatusDeps(), listing());
    },
    sessionLines: async () => {
      const [{ localSessionLines }, { createRealStatusDeps }] = await Promise.all([
        import('./local-lines.js'),
        import('../../analytics/sync/status.js'),
      ]);
      return localSessionLines(createRealStatusDeps(), listing());
    },
    teardown: localTeardown,
    daemon: {
      async start(opts) {
        const port = opts.port ? parsePortOption(opts.port, DEFAULT_DAEMON_PORT) : undefined;
        printRunning(await startLocalDaemon(port));
      },
      async restart() {
        printRunning(await restartLocalDaemon());
      },
    },
  };
  made.add(collection);
  return collection;
}
