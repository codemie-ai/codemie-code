/**
 * The proxy diagnosis of a machine in the local mode: no sign-in, upstream or delivery section — there is no CodeMie
 * backend — and one `local` section: the analytics folder, the scheduled job, the Copilot hooks' Node and CLI, the
 * clients found and not set up, and the last delivery per target. No
 * hint names `proxy connect` or `proxy disconnect`, which the local mode refuses.
 */
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  analyticsFolderRoot,
  folderSessionIdOf,
  localSpoolRoot,
  MOVING_SUFFIX,
} from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { listSessionIdsIn } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { TargetId } from '../../analytics/sync/run-sync.js';
import { resolveSchedulerName, type Scheduler } from '../../analytics/sync/scheduler/index.js';
import { endedWithWarning, lastRunText, parseLastRun, readMarkerState, type StatusDeps } from '../../analytics/sync/status.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { readCopilotChatHookCommand } from '../../proxy/connectors/copilot-chat-otlp.js';
import { readCopilotCliHookCommand } from '../../proxy/connectors/copilot-cli-otlp.js';
import { PROXY_DOCTOR_GROUPS, type ProxyDoctorGroup } from '../../proxy/doctor/groups.js';
import type { DoctorPlan, DoctorRemedies } from '../../proxy/doctor/plan.js';
import { guarded, type Sections } from '../../proxy/doctor/sections.js';
import { renderSessionLines } from '../../proxy/session-lines.js';
import type { SessionLine, SessionReport } from '../../proxy/session-state.js';
import { clientsNotSetUp } from './local-install.js';

const INSTALL_COMMAND = 'codemie analytics sync install';
const REINSTALL_HINT = `Run \`${INSTALL_COMMAND}\` again.`;
const FIX_THEN_REINSTALL_HINT = `Fix that, then run \`${INSTALL_COMMAND}\` again.`;
const RUN_HINT = 'Run `codemie analytics sync run` to try again.';
const MARKER_HINT = 'Remove the delivery marker (`analytics-last-sent*` in the CodeMie home); the next delivery writes it again.';

export const LOCAL_REMEDIES: DoctorRemedies = {
  connect: () => INSTALL_COMMAND,
  disconnect: () => INSTALL_COMMAND,
  connectAnalytics: INSTALL_COMMAND,
  start: 'codemie proxy start, or the next Claude Code or Copilot event starts it',
  restart: 'codemie proxy restart',
  reconnect: `run \`${INSTALL_COMMAND}\``,
  // An excluded session carries an exclusion mark and is never gathered again.
  resumeNote: () => 'A session that fired an event while collection was off stays out; sessions started from now on are gathered.',
};

const BACKEND_ONLY_IDS: readonly string[] = ['auth', 'upstream', 'delivery'];

/** Today's groups without those of the sign-in, upstream and delivery, and the `local` group (its `local` and `sessions` sections) after the connectors. */
const LOCAL_GROUPS: readonly ProxyDoctorGroup[] = PROXY_DOCTOR_GROUPS
  .filter((group) => !group.ids.some((id) => BACKEND_ONLY_IDS.includes(id)))
  .flatMap((group) => (group.title === 'Analytics connectors'
    ? [group, { title: 'Local analytics', ids: ['local', 'sessions'] as const }]
    : [group]));

/** A folder file's write time; `undefined` when it is gone since the listing. */
async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The analytics folder: its sessions and the newest write, or a warning when it is missing. A file gone between the
 * listing and its `stat` is not counted.
 */
async function folderRows(): Promise<Sections> {
  const root = analyticsFolderRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [{ id: 'local', status: 'warn', message: `Local analytics folder is missing (${root})`, hint: REINSTALL_HINT }];
  }
  const listed = names.filter((name) => !name.endsWith(MOVING_SUFFIX) && folderSessionIdOf(name) !== undefined);
  const times = await Promise.all(listed.map((name) => mtimeOf(join(root, name))));
  const files = listed.filter((_, index) => times[index] !== undefined);
  const sessions = new Set(files.map(folderSessionIdOf)).size;
  if (files.length === 0) return [{ id: 'local', status: 'ok', message: 'Local analytics folder: 0 sessions' }];
  const newest = times.reduce<number>((max, time) => (time !== undefined && time > max ? time : max), -Infinity);
  return [{
    id: 'local',
    status: 'ok',
    message: `Local analytics folder: ${sessions} session${sessions === 1 ? '' : 's'}, newest ${new Date(newest).toISOString()}`,
  }];
}

/**
 * The Node and entry of the scheduled job: those of its registered command when it reads back; else, for a job that is
 * present but cannot be read, the `localJob` the install saved; else `null`.
 */
export async function jobPaths(job: Scheduler, settings: SyncSettings): Promise<{ node: string; entry: string } | null> {
  const cmd = await job.command();
  if (cmd !== null) return cmd;
  if (settings.localJob !== undefined && (await job.exists()) === 'present') return settings.localJob;
  return null;
}

/** Of a job's Node and entry, those that do not exist; none for no paths. */
export function missingJobPaths(paths: { node: string; entry: string } | null): string[] {
  return paths === null ? [] : [paths.node, paths.entry].filter((path) => !existsSync(path));
}

/** The doctor row of one missing path of the scheduled job's command. */
export function missingJobPathRow(path: string): { id: 'local'; status: 'error'; message: string; hint: string } {
  return { id: 'local', status: 'error', message: `The scheduled job points at a missing Node or CLI (${path})`, hint: REINSTALL_HINT };
}

/** The scheduled job of the saved name, and the Node and CLI it runs (`jobPaths`). */
async function jobRows(settings: SyncSettings, status: StatusDeps): Promise<Sections> {
  const name = resolveSchedulerName(settings, process.platform);
  const job = status.schedulerFor(name);
  const rows: Sections = (await job.query()) === 'enabled'
    ? [{ id: 'local', status: 'ok', message: `Scheduled job ${name}: enabled` }]
    : [{ id: 'local', status: 'error', message: `Scheduled job ${name}: not registered or disabled`, hint: REINSTALL_HINT }];
  rows.push(...missingJobPaths(await jobPaths(job, settings)).map(missingJobPathRow));
  return rows;
}

/** One row per missing Node or CLI of the Copilot CLI and Copilot Chat hooks; none for a client with no hook file. */
async function hookRows(): Promise<Sections> {
  const hooks = [
    { label: 'Copilot CLI', command: await readCopilotCliHookCommand() },
    { label: 'Copilot Chat', command: await readCopilotChatHookCommand() },
  ];
  return hooks.flatMap(({ label, command }) =>
    command === null
      ? []
      : [command.node, command.script]
        .filter((path): path is string => path !== null && !existsSync(path))
        .map((path) => ({
          id: 'local' as const,
          status: 'error' as const,
          message: `The ${label} hook points at a missing Node or CLI (${path})`,
          hint: REINSTALL_HINT,
        }))
  );
}

function targetsOf(settings: SyncSettings): TargetId[] {
  return [
    ...(settings.webhookUrl !== undefined ? ['webhook' as const] : []),
    ...(settings.git !== undefined ? ['git' as const] : []),
  ];
}

/**
 * Per target: the last run from the run log, a warning when it failed or delivered with a warning, and the last
 * successful delivery from its marker; a marker that cannot be read warns on its own target's row and leaves every
 * other row. A target nothing was delivered to yet is no problem: a fresh install has none.
 */
async function deliveryRows(settings: SyncSettings, status: StatusDeps): Promise<Sections> {
  const log = await status.readLog();
  const now = status.now();
  const rows: Sections = [];
  for (const target of targetsOf(settings)) {
    const lastRun = log === null ? null : parseLastRun(log, target);
    const lastRunMessage = `Last run (${target}): ${lastRunText(lastRun)}`;
    if (lastRun !== null && (lastRun.outcome.startsWith('fail') || endedWithWarning(lastRun.outcome))) {
      rows.push({ id: 'local', status: 'warn', message: lastRunMessage, hint: RUN_HINT });
    } else {
      rows.push({ id: 'local', status: 'info', message: lastRunMessage });
    }
    const marker = await readMarkerState(status, target, now);
    if (marker.kind === 'none') {
      rows.push({ id: 'local', status: 'info', message: `Nothing delivered yet to ${target}` });
    } else if (marker.kind === 'unreadable') {
      rows.push({ id: 'local', status: 'warn', message: `Last delivery to ${target}: unknown (${marker.reason})`, hint: MARKER_HINT });
    } else {
      rows.push({ id: 'local', status: 'ok', message: `Last delivery to ${target}: ${marker.at.toISOString()}` });
    }
  }
  return rows;
}

/** A folder session counts as recent when its newest file was written within this window. */
const SESSION_WINDOW_MS = 24 * 3_600_000;

/** The ids of the sessions in the local spool (the daemon's, not the proxy's), read by its path: this process's spool root is not renamed. */
function localSpoolSessionIds(): Promise<string[]> {
  return listSessionIdsIn(localSpoolRoot());
}

/** Each folder session written within the window, with the newest mtime of its files (ms). */
async function recentFolderSessions(now: Date): Promise<Map<string, number>> {
  const root = analyticsFolderRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  const listed = names.filter((name) => !name.endsWith(MOVING_SUFFIX) && folderSessionIdOf(name) !== undefined);
  const times = await Promise.all(listed.map((name) => mtimeOf(join(root, name))));
  const newest = new Map<string, number>();
  listed.forEach((name, index) => {
    const time = times[index];
    const id = folderSessionIdOf(name);
    if (time === undefined || id === undefined) return;
    if (time > (newest.get(id) ?? -Infinity)) newest.set(id, time);
  });
  const since = now.getTime() - SESSION_WINDOW_MS;
  return new Map([...newest].filter(([, time]) => time >= since));
}

/** {@link recentFolderSessions}, an unreadable folder giving none, so the local spool's sessions are still listed. */
async function recentFolderSessionsOrNone(now: Date): Promise<Map<string, number>> {
  try {
    return await recentFolderSessions(now);
  } catch (error) {
    logger.debug('[local] folder sessions not read', ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) }));
    return new Map();
  }
}

function localLine(id: string, movedAt: string | null): SessionLine {
  return { id, mode: 'local', project: null, environment: null, lastDeliveryAt: null, movedAt, state: null };
}

/**
 * The local mode's session lines: the sessions of the local spool (not moved yet), then the folder sessions written
 * in the last 24 hours (moved, at the newest mtime of their files, an ISO time); a session in both is one line, not
 * moved yet. Order: not moved yet by id, then moved by newest first (id on a tie). Never rejects: an unreadable folder
 * gives no moved lines, any other failure no lines, each with a debug entry.
 */
export async function localSessionReport(now: Date): Promise<SessionReport> {
  try {
    const waiting = [...new Set(await localSpoolSessionIds())].sort();
    const moved = [...(await recentFolderSessionsOrNone(now))]
      .filter(([id]) => !waiting.includes(id))
      .sort(([idA, a], [idB, b]) => b - a || idA.localeCompare(idB));
    return {
      lines: [...waiting.map((id) => localLine(id, null)), ...moved.map(([id, time]) => localLine(id, new Date(time).toISOString()))],
      olderDaemon: false,
    };
  } catch (error) {
    logger.debug('[local] session lines not read', ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) }));
    return { lines: [], olderDaemon: false };
  }
}

async function installedSettings(status: StatusDeps): Promise<SyncSettings> {
  const settings = await status.loadSettings();
  if (settings === null) throw new ConfigurationError('analytics sync is not installed');
  return settings;
}

/** The folder, job and hook rows, the ones `proxy analytics status` shows as its delivery health. */
async function folderAndJobRows(status: StatusDeps): Promise<Sections> {
  return [...(await folderRows()), ...(await jobRows(await installedSettings(status), status)), ...(await hookRows())];
}

/**
 * One warning per client found on this machine and not set up for the local mode, with its reason when it has one; a
 * reason lies in the client's own config, which the install run again does not change, so its row asks to fix it first.
 */
async function notSetUpRows(notSetUp: typeof clientsNotSetUp): Promise<Sections> {
  return (await notSetUp()).map(({ label, reason }) => ({
    id: 'local' as const,
    status: 'warn' as const,
    message: `${label} is on this machine and is not set up for the local mode${reason !== undefined ? `: ${reason}` : ''}`,
    hint: reason !== undefined ? FIX_THEN_REINSTALL_HINT : REINSTALL_HINT,
  }));
}

/**
 * The local mode's `DoctorPlan`; `status` gives the settings, the scheduler, the run log and the markers, `notSetUp`
 * the clients found and not set up.
 */
export function localDoctorPlan(status: StatusDeps, notSetUp: typeof clientsNotSetUp = clientsNotSetUp): DoctorPlan {
  return {
    remedies: LOCAL_REMEDIES,
    authSections: async () => [],
    deliverySections: async () => [],
    extraSections: () =>
      guarded('local', 'Local analytics', async () => [
        ...(await folderAndJobRows(status)),
        ...(await notSetUpRows(notSetUp)),
        ...(await deliveryRows(await installedSettings(status), status)),
      ]).then(async (rows) => [
        ...rows,
        ...renderSessionLines(await localSessionReport(status.now()), { doctor: true }).map((message) => ({
          id: 'sessions' as const,
          status: 'info' as const,
          message,
        })),
      ]),
    groups: LOCAL_GROUPS,
    daemonLabel: () => 'local analytics mode',
    nextSteps: () => ['codemie proxy start', 'codemie analytics sync status', 'codemie proxy doctor'],
    authProbe: () => false,
    statusLines: () => [],
    deliveryHealth: async ({ json }) => {
      const rows = await guarded('local', 'Local analytics', () => folderAndJobRows(status));
      const plain = rows.map(({ status: rowStatus, message, hint }) => ({ status: rowStatus, message, ...(hint !== undefined && { hint }) }));
      return {
        ...(json && { json: plain }),
        lines: plain.map((row) => (row.hint ? `${row.message} — ${row.hint}` : row.message)),
      };
    },
    sessionLines: () => localSessionReport(status.now()),
    noProfileRow: () => ({ status: 'info', message: 'No CLI profile: this machine is in the local analytics mode' }),
  };
}
