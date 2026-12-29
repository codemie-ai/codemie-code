/**
 * What the commands print for a machine whose background destination is the local folder: the `sync status` lines,
 * the doctor rows and the per-session lines. No sign-in, upstream or delivery-to-backend row: there is no backend.
 * Every row of a problem names its fix; the fix of the install is the line the team lead shared, never the bare
 * command, which refuses without a target.
 */
import { existsSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  analyticsFolderRoot,
  folderSessionIdOf,
  MOVING_SUFFIX,
} from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { markedSessionIds } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { listSessionIdsStrict } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { parseHookCommandHead, resolveCodemieBinary } from '@/utils/hook-command.js';
import { isSamePath } from '@/utils/paths.js';
import { DEFAULT_LOOKBACK_DAYS } from '../../analytics/sync/config-store.js';
import type { TargetId } from '../../analytics/sync/run-sync.js';
import { resolveJobCommand, resolveSchedulerName, type Scheduler } from '../../analytics/sync/scheduler/index.js';
import { gradeJob } from '../../analytics/sync/grade.js';
import { QUERY_TIMEOUT_MS } from '../../analytics/sync/scheduler/exec.js';
import { gradeTargetOf, keptPresence, lastRunText, parseLastRun, type StatusDeps } from '../../analytics/sync/status.js';
import type { Level } from '../../analytics/health/contract.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { readClaudeCodeHookCommand } from '../../proxy/connectors/claude-code-otlp.js';
import { readCopilotChatHookCommand } from '../../proxy/connectors/copilot-chat-otlp.js';
import { readCopilotCliHookCommand } from '../../proxy/connectors/copilot-cli-otlp.js';
import { cliEntryScript } from '../../proxy/connectors/hook-runtime.js';
import { clientsNotSetUp, localModeText } from './local-plan.js';
import { LEAD_INSTALL_LINE } from './local-hint.js';
import { withLocalSpool } from './local-spool.js';
import { sessionCountsByState } from '../../proxy/session-state.js';
import type {
  CollectionDoctorRow,
  CollectionDoctorSection,
  CollectionStatusContext,
  LocalSessionLine,
  LocalSessions,
  LocalSessionState,
} from './types.js';

const INSTALL_HINT = `Run ${LEAD_INSTALL_LINE}.`;
const STATUS_HINT = 'Run `codemie analytics sync status`.';
/** At most this many session lines, as the project's per-session lines print. */
const SESSION_LINE_LIMIT = 50;

async function samePathResolved(a: string, b: string): Promise<boolean> {
  const real = async (path: string): Promise<string> => realpath(path).catch(() => path);
  return isSamePath(await real(a), await real(b));
}

/** One row per path of `paths` that is gone. */
function goneRows(what: string, paths: readonly string[]): CollectionDoctorRow[] {
  return paths.filter((path) => !existsSync(path))
    .map((path) => ({ status: 'error', message: `${what} points at a missing Node or script (${path})`, hint: INSTALL_HINT }));
}

/**
 * The rows of a recorded Node and script: one per path that is gone, else one when the script is not `own`; with no
 * `own` (`null`), the gone rows alone.
 */
async function pathRows(what: string, paths: { node: string | null; script: string }, own: string | null): Promise<CollectionDoctorRow[]> {
  const gone = goneRows(what, [paths.node, paths.script].filter((path): path is string => path !== null));
  if (gone.length > 0) return gone;
  if (own === null || (await samePathResolved(paths.script, own))) return [];
  return [{ status: 'warn', message: `${what} runs another CodeMie CLI (${paths.script})`, hint: INSTALL_HINT }];
}

/** The status lines: the mode, the sync email, a line per missing Node or script of the job. */
export async function localStatusLines({ resolveIdentity, job }: CollectionStatusContext): Promise<string[]> {
  const lines = [`Mode: ${localModeText()}`];
  const email = await resolveIdentity().catch(() => null);
  if (email !== null) lines.push(`  Sync email:            ${email}`);
  const cmd = await job.command();
  if (cmd !== null) {
    for (const path of [cmd.node, cmd.entry].filter((p) => !existsSync(p))) {
      lines.push(`  The scheduled job points at a missing Node or script (${path}) — ${INSTALL_HINT}`);
    }
  }
  return lines;
}

/** A file's write time; `undefined` when it is gone since the listing. */
async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The newest write of each session of the analytics folder; `null` when the folder is missing. */
export async function folderSessions(): Promise<Map<string, number> | null> {
  let names: string[];
  try {
    names = await readdir(analyticsFolderRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const newest = new Map<string, number>();
  for (const name of names) {
    const id = name.endsWith(MOVING_SUFFIX) ? undefined : folderSessionIdOf(name);
    const time = id === undefined ? undefined : await mtimeOf(join(analyticsFolderRoot(), name));
    if (id !== undefined && time !== undefined) newest.set(id, Math.max(newest.get(id) ?? 0, time));
  }
  return newest;
}

function targetsOf(settings: SyncSettings | null): TargetId[] {
  if (settings === null) return [];
  return [...(settings.webhookUrl !== undefined ? ['webhook' as const] : []), ...(settings.git !== undefined ? ['git' as const] : [])];
}

async function folderRows(sessions: Map<string, number> | null): Promise<CollectionDoctorRow[]> {
  if (sessions === null) {
    return [{ status: 'warn', message: `Local analytics folder is missing (${analyticsFolderRoot()})`, hint: INSTALL_HINT }];
  }
  if (sessions.size === 0) return [{ status: 'ok', message: 'Local analytics folder: 0 sessions' }];
  // No spread: the folder is never cleaned, and one argument per session would pass the engine's argument limit.
  const newest = new Date([...sessions.values()].reduce((a, b) => Math.max(a, b))).toISOString();
  return [{ status: 'ok', message: `Local analytics folder: ${sessions.size} session${sessions.size === 1 ? '' : 's'}, newest ${newest}` }];
}

/** The doctor's row status of a grade level: `unknown` is drawn as `info`. */
const rowStatus = (level: Level): CollectionDoctorRow['status'] => (level === 'unknown' ? 'info' : level);

async function jobRows(settings: SyncSettings | null, status: StatusDeps): Promise<CollectionDoctorRow[]> {
  const name = resolveSchedulerName(settings ?? {}, process.platform);
  const job: Scheduler = status.schedulerFor(name);
  const state = settings === null ? 'disabled' : await job.query(QUERY_TIMEOUT_MS);
  // The OS is asked whether the job exists only when it reported it disabled, or when there are no settings.
  const presence = state === 'disabled'
    ? settings === null
      ? await keptPresence(status, await status.readSettingsRaw().catch(() => null))
      : await job.exists()
    : 'unknown';
  const grade = gradeJob({ settings, jobState: state, keptPresence: presence });
  if (grade?.reason === 'unchecked') return [{ status: rowStatus(grade.level), message: `Scheduled job ${name}: could not be checked`, hint: INSTALL_HINT }];
  if (grade !== null) {
    return [{ status: rowStatus(grade.level), message: `Scheduled job ${name}: not registered or disabled`, hint: INSTALL_HINT }];
  }
  const rows: CollectionDoctorRow[] = [{ status: 'ok', message: `Scheduled job ${name}: enabled` }];
  const cmd = await job.command();
  if (cmd !== null) rows.push(...(await pathRows('The scheduled job', { node: cmd.node, script: cmd.entry }, (await resolveJobCommand()).entry)));
  return rows;
}

/**
 * The Claude Code hook's rows: none for a bare `codemie hook …`, else as a recorded Node and script against the
 * `codemie` this CLI resolves now; the gone rows alone when this CLI resolves no absolute path for itself.
 */
async function claudeCodeHookRows(): Promise<CollectionDoctorRow[]> {
  const paths = await readClaudeCodeHookCommand();
  if (paths === null) return [];
  const resolved = parseHookCommandHead(await resolveCodemieBinary())?.paths.at(-1);
  const own = resolved !== undefined && isAbsolute(resolved) ? resolved : null;
  return pathRows('The Claude Code hook', { node: paths.length > 1 ? paths[0] : null, script: paths[paths.length - 1] }, own);
}

async function hookRows(): Promise<CollectionDoctorRow[]> {
  const own = cliEntryScript();
  const hooks = [
    { what: 'The Copilot CLI hook', paths: await readCopilotCliHookCommand() },
    { what: 'The Copilot Chat hook', paths: await readCopilotChatHookCommand() },
  ];
  const rows = await claudeCodeHookRows();
  for (const { what, paths } of hooks) if (paths !== null) rows.push(...(await pathRows(what, paths, own)));
  return rows;
}

async function clientRows(): Promise<CollectionDoctorRow[]> {
  return (await clientsNotSetUp()).map(({ label, reason }) => ({
    status: 'warn',
    message: `${label} is on this machine and is not set up for the local folder${reason !== undefined ? `: ${reason}` : ''}`,
    hint: INSTALL_HINT,
  }));
}

async function deliveryRows(settings: SyncSettings | null, status: StatusDeps): Promise<CollectionDoctorRow[]> {
  const log = await status.readLog();
  const rows: CollectionDoctorRow[] = [];
  for (const target of targetsOf(settings)) {
    const lastRun = log === null ? null : parseLastRun(log, target);
    const grade = settings === null ? null : await gradeTargetOf(status, settings, lastRun, status.now());
    // A failed run stays a warning here, as the doctor always drew it, so its exit code and `--json` status keep;
    // `analytics health` and `sync status` grade it `error`.
    const level = grade === null ? 'unknown' : grade.level === 'error' ? 'warn' : grade.level;
    rows.push({
      status: rowStatus(level),
      message: `Last run (${target}): ${lastRunText(lastRun)}`,
      ...(level === 'warn' ? { hint: STATUS_HINT } : {}),
    });
    const marker = await status.readMarker(target, status.now()).catch(() => undefined);
    rows.push(
      marker === undefined
        ? { status: 'warn', message: `Last delivery to ${target}: unknown`, hint: STATUS_HINT }
        : { status: marker === null ? 'info' : 'ok', message: `Last delivery to ${target}: ${marker === null ? 'not delivered yet' : marker.toISOString()}` }
    );
  }
  return rows;
}

/**
 * The doctor section of the local folder: the folder, the job, the hooks, the clients not set up, the deliveries.
 * `folder` is the listing of the analytics folder, shared with `localSessionLines` in one composition; settings that
 * cannot be loaded give the one error row and leave the listing unread.
 */
export async function localDoctorSections(
  status: StatusDeps,
  folder: Promise<Map<string, number> | null> = folderSessions()
): Promise<CollectionDoctorSection[]> {
  // The listing runs already: handled before the first await, so a rejection meanwhile is never unhandled; the
  // `await folder` below still rejects with it.
  folder.catch(() => undefined);
  let settings: SyncSettings | null;
  try {
    settings = await status.loadSettings();
  } catch (error) {
    return [{
      title: 'Local analytics',
      rows: [{ status: 'error', message: getErrorMessage(error), hint: INSTALL_HINT }],
    }];
  }
  return [{
    title: 'Local analytics',
    rows: [
      ...(await folderRows(await folder)),
      ...(await jobRows(settings, status)),
      ...(await hookRows()),
      ...(await clientRows()),
      ...(await deliveryRows(settings, status)),
    ],
  }];
}

/**
 * Every session of the local spool, of the folder inside the lookback and with a move marker in the folder, newest
 * first: a session is delivered to a target when its newest folder file is not newer than that target's marker. A
 * session with a move marker is `move_unfinished` and not delivered to any target: the daily run leaves it out while
 * the marker is there. A part that cannot be read — the settings, a marker, the folder's listing, the spool, the move
 * markers — is read as empty and the answer is `unread`, with the first such error's message. `folder` is the listing of the analytics folder, shared with
 * `localDoctorSections` in one composition.
 */
export async function localSessionLines(
  status: StatusDeps,
  folder: Promise<Map<string, number> | null> = folderSessions()
): Promise<LocalSessions> {
  // As in `localDoctorSections`: the running listing is handled before the first await.
  folder.catch(() => undefined);
  let unread = false;
  let unreadMessage: string | null = null;
  const orEmpty = <T>(empty: T) => (error: unknown): T => {
    unread = true;
    unreadMessage ??= getErrorMessage(error);
    logger.debug('[local-lines] a part of the local sessions was not read', ...sanitizeLogArgs({ err: getErrorMessage(error) }));
    return empty;
  };
  const settings = await status.loadSettings().catch(orEmpty(null));
  const now = status.now();
  const lookbackDays = settings?.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const since = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;
  const moved = (await folder.catch(orEmpty(null))) ?? new Map<string, number>();
  const sessions = new Map<string, number | undefined>();
  for (const [id, time] of moved) if (time >= since) sessions.set(id, time);
  const spooled = await withLocalSpool(listSessionIdsStrict).catch(orEmpty<string[]>([]));
  for (const id of spooled) if (!sessions.has(id)) sessions.set(id, undefined);
  const marked = new Set(await markedSessionIds().catch(orEmpty<string[]>([])));
  for (const id of marked) if (!sessions.has(id)) sessions.set(id, moved.get(id));
  const markers = await Promise.all(
    targetsOf(settings).map(async (target) => ({ target, at: await status.readMarker(target, now).catch(orEmpty(null)) }))
  );
  const ordered = [...sessions].sort(([a, ta], [b, tb]) => (tb ?? Infinity) - (ta ?? Infinity) || (a < b ? -1 : 1));
  const lines = ordered.map(([id, time]): LocalSessionLine => {
    const moving = marked.has(id);
    const deliveries = markers.map(({ target, at }) => ({
      target,
      at: !moving && time !== undefined && at !== null && time <= at.getTime() ? at.toISOString() : null,
    }));
    const state: LocalSessionState = moving
      ? 'move_unfinished'
      : time === undefined
        ? 'not_moved'
        : deliveries.length > 0 && deliveries.every(({ at }) => at !== null) ? 'moved_delivered' : 'moved_not_delivered';
    return { id, move: time === undefined ? null : new Date(time).toISOString(), deliveries, state };
  });
  return { lines, lookbackDays, unread, unreadMessage };
}

/**
 * The text rows of the local sessions, at most 50 and then `… and N more`:
 * `<id> · local folder · moved <ISO> | not moved yet | move not finished · last delivery <target>: <ISO> | not delivered yet`.
 */
export function renderLocalSessionLines(lines: readonly LocalSessionLine[]): string[] {
  const rows = lines.slice(0, SESSION_LINE_LIMIT).map(({ id, move, deliveries, state }) => {
    const delivery = deliveries.length === 0
      ? ['not delivered yet']
      : deliveries.map(({ target, at }) => `last delivery ${target}: ${at ?? 'not delivered yet'}`);
    const moveText = state === 'move_unfinished' ? 'move not finished' : move !== null ? `moved ${move}` : 'not moved yet';
    return [id, 'local folder', moveText, ...delivery].join(' · ');
  });
  if (lines.length > SESSION_LINE_LIMIT) rows.push(`… and ${lines.length - SESSION_LINE_LIMIT} more`);
  return rows;
}

/**
 * The one row that counts the local sessions by state, the states with sessions only:
 * `Sessions of the last <N> days: 3 not moved yet, 1 move not finished, 12 moved — 10 delivered, 2 not delivered yet`;
 * a part that could not be read gives `Sessions of the last <N> days could not be counted`, never a count, its hint
 * pointing to `codemie proxy analytics status`, which names the part it cannot read; no session, no row.
 */
export function localSessionCountRow({ lines, lookbackDays, unread }: LocalSessions): CollectionDoctorRow | null {
  const head = `Sessions of the last ${lookbackDays} day${lookbackDays === 1 ? '' : 's'}`;
  if (unread) {
    return { status: 'info', message: `${head} could not be counted`, hint: 'Run `codemie proxy analytics status` to see which part cannot be read.' };
  }
  const hint = 'Run `codemie proxy analytics status` for the list.';
  if (lines.length === 0) return null;
  const counts = sessionCountsByState(lines);
  const delivered = counts.moved_delivered ?? 0;
  const notDelivered = counts.moved_not_delivered ?? 0;
  const movedParts = [
    ...(delivered > 0 ? [`${delivered} delivered`] : []),
    ...(notDelivered > 0 ? [`${notDelivered} not delivered yet`] : []),
  ];
  const parts = [
    ...(counts.not_moved ? [`${counts.not_moved} not moved yet`] : []),
    ...(counts.move_unfinished ? [`${counts.move_unfinished} move not finished`] : []),
    ...(movedParts.length > 0 ? [`${delivered + notDelivered} moved — ${movedParts.join(', ')}`] : []),
  ];
  return { status: 'info', message: `${head}: ${parts.join(', ')}`, hint };
}
