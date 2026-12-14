/**
 * Sync runner for `codemie analytics sync run` — multi-target, unattended.
 *
 * Ties together settings, identity, the daily window, the in-process report builder and
 * target delivery (webhook and/or git) into one run. Every side effect (clock, settings,
 * identity, marker, fs, delivery, output) is injected via {@link SyncDeps} so tests run
 * without network or real files.
 *
 * `runSync` first moves what the local spool holds past its grace into the analytics folder, once, before it takes
 * the run's time — beside a live local daemon it moves nothing, that daemon's own sweep does — then resolves identity once and loops over the targets configured in `settings` (webhook, then git, in that order — whichever of
 * `webhookUrl`/`git` is present). Each target gets its own marker-derived window, its own file names
 * (`exportBaseName`), its own files — the OTLP files of the analytics folder, then the JSON report — its own delivery
 * of them and its own marker move, so one target's failure never blocks or rolls back another's delivery (AC7/AC8).
 *
 * `runSync` never throws and never calls `process.exit`. Every outcome for a target —
 * success, a skipped empty window, or a failure — prints and appends exactly one line via
 * {@link formatLogLine}:
 *   `<ISO> ok sent <name> <bytes> target=<id>` (one file), `<ISO> ok sent <n> files <total bytes> target=<id>`
 *   `<ISO> skip <reason> target=<id>`
 *   `<ISO> fail <setup|export|send> <redacted detail> target=<id>`
 *   `<ISO> fail export <part> not built, …: <error> (sent <what the ok line names>) (warning: …) target=<id>`, the
 *   same ` (warning: …)` parts as an `ok sent` line
 * A run whose sync email differs from the one the email marker holds also logs, once and before its targets' lines,
 *   `<ISO> warn sync email changed from <old> to <new>: the sessions of the lookback go out under <new> too`
 * with no ` target=<id>` suffix; `status` reads no outcome from it. Every session of a target's window goes out under
 * the run's email. The email marker (the email of the last delivery) is written after the run's first delivery that
 * resolves, whether or not the target's time marker moves; a failed write is a warning on that target's line. A machine
 * with no email marker yet is not flagged on its first change.
 * A whole part not built (the OTLP files or the JSON report, its builder having thrown) fails the target: what was
 * built is delivered and the line is the last shape above. An `ok sent` line carries ` (warning: <what>)` for a session
 * file that could not be read (the marker stays) and for what the run leaves out and names without keeping the marker
 * for it (a run that delivers moves the marker when nothing else keeps it), before the marker's own warning; a `skip`
 * line carries the second alone; a run with no file and a part not built or a session not read is `fail export`.
 * A setup failure resolved before any target is chosen (no settings file, no configured
 * target, no resolvable identity) carries no ` target=<id>` suffix and counts for every
 * target in `status`; a target whose own marker cannot be read fails `setup` with its
 * suffix and the remaining targets still run. Exit code is 1 if any
 * target failed (or the run failed in setup), 0 otherwise. Category mapping per target:
 * a report-build failure -> `export`; a webhook delivery failure -> `export` when it is an
 * `ExportTooLargeError` (its message carries the byte count), else `send`; a git delivery
 * failure is `send`, with its detail carrying {@link gitHint}, but for a file too large, `export` as for the webhook.
 * A name that cannot be built (the installation id empty or unreadable) fails that target's files `export`. The
 * marker for a target only moves (to the run's `now()`) after that target's delivery resolves with no part not built
 * and no session not read — never on `skip` or `fail`. A marker write that fails after delivery keeps the `ok sent` outcome
 * (exit 0 for that target) with a warning suffix; a run-log append that fails is ignored.
 */
import { appendFile, chmod, mkdir } from 'fs/promises';
import { dirname } from 'path';

import { getCodemiePath } from '@/utils/paths.js';
import { ExportTooLargeError, SyncGitError, SyncTargetMissingError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { moveLocalSpool } from '@/cli/commands/shared/analytics-collection/local-spool.js';

import { DEFAULT_LOOKBACK_DAYS, loadSyncSettings } from './config-store.js';
import { realIdentityDeps, resolveSyncIdentity } from './identity.js';
import {
  readMarker,
  readSyncEmailMarker,
  sameSyncEmail,
  syncEmailChangeSentence,
  writeMarker,
  writeSyncEmailMarker,
  type SyncEmailMarker,
} from './marker.js';
import { includeExternalFor } from './policy.js';
import { errorMessage, redactSecrets } from './redact.js';
import { buildSyncReport, type SyncReportBuild } from './report-builder.js';
import { exportBaseName, exportInstallationId } from './export-name.js';
import { buildOtlpFiles } from './otlp-file-builder.js';
import { createGitRunner, gitHint } from './targets/git-client.js';
import { GitTarget, gitMarkerPath } from './targets/git-target.js';
import { sendWebhookFiles } from './targets/webhook-target.js';
import type { SyncFiles, SyncReport, SyncSettings } from './types.js';
import { dailyWindow, type SyncWindow } from './window.js';
import type { LeftOutRecord } from '../data-loader.js';
import { SessionsSource } from '../sources/sessions-source.js';
import type { AnalyticsSource } from '../sources/types.js';

/** A `codemie analytics sync` delivery target. */
export type TargetId = 'webhook' | 'git';

/** Every side effect `runSync` needs, injected so tests run without network or real files. */
export interface SyncDeps {
  now(): Date;
  loadSettings(): Promise<SyncSettings | null>;
  resolveIdentity(): Promise<string>;
  /** The machine's installation id, part of the run's file names. */
  installationId(): Promise<string>;
  /**
   * Moves what the local spool holds past its grace into the analytics folder, before any file is built; a live local
   * daemon moves it itself.
   */
  sweepLocalSpool(): Promise<void>;
  buildReport: typeof buildSyncReport;
  /** The OTLP files of the analytics folder for a window; `null` with no folder or nothing in it. */
  buildOtlpFiles(input: { window: SyncWindow; email: string; baseName: string }): Promise<SyncFiles | null>;
  deliver(target: TargetId, settings: SyncSettings, email: string, reports: SyncReport[]): Promise<void>;
  readMarker(target: TargetId, now: Date): Promise<Date | null>;
  writeMarker(target: TargetId, at: Date): Promise<void>;
  /** The email marker; `null` when no delivery of this CLI wrote one or it does not read. */
  readEmailMarker(): Promise<SyncEmailMarker | null>;
  writeEmailMarker(marker: SyncEmailMarker): Promise<void>;
  appendLog(line: string): Promise<void>;
  print(line: string): void;
  platform: NodeJS.Platform;
  /** The analytics data source `buildReport` loads sessions from. */
  source: AnalyticsSource;
}

type Outcome = 'ok' | 'skip' | 'fail' | 'warn';

/** Format one log/print line: `<ISO> <outcome> <rest>`, with a trailing ` target=<id>` when
 * `target` is given, and any secret redacted. Line breaks in `rest` (multi-line git stderr)
 * are collapsed to ` | `, so every outcome is exactly one physical line and its
 * ` target=<id>` suffix stays on the line `status` parses. */
export function formatLogLine(at: Date, outcome: Outcome, rest: string, target?: TargetId): string {
  const suffix = target === undefined ? '' : ` target=${target}`;
  const singleLine = rest.trim().replace(/\s*[\r\n]+\s*/g, ' | ');
  return redactSecrets(`${at.toISOString()} ${outcome} ${singleLine}${suffix}`);
}

async function emit(
  deps: SyncDeps,
  now: Date,
  outcome: Outcome,
  rest: string,
  target?: TargetId
): Promise<void> {
  const line = formatLogLine(now, outcome, rest, target);
  deps.print(line);
  // Best-effort: an unwritable log (permissions, full disk) must not turn the run into a
  // rejection — the printed line still carries the outcome and the exit code is unchanged.
  await deps.appendLog(line).catch(() => undefined);
}

/** Move `target`'s marker after a delivered report. A failure here does not undo the
 * delivery, so it becomes a warning on the `ok sent` line (the next run re-sends this
 * window) rather than a `fail setup`. Returns that warning suffix, or `''` when the marker
 * was saved. */
async function moveMarker(deps: SyncDeps, target: TargetId, now: Date): Promise<string> {
  try {
    await deps.writeMarker(target, now);
    return '';
  } catch (err) {
    return ` (warning: last-sent marker not saved, the next run re-sends this window: ${errorMessage(err)})`;
  }
}

/** The targets `settings` configures, in delivery order (webhook, then git). */
function configuredTargets(settings: SyncSettings): TargetId[] {
  const targets: TargetId[] = [];
  if (settings.webhookUrl !== undefined) {
    targets.push('webhook');
  }
  if (settings.git !== undefined) {
    targets.push('git');
  }
  return targets;
}

/** The sync email of a run; `markerSaved` once the run wrote the email marker (or failed to). */
interface RunEmail {
  email: string;
  markerSaved: boolean;
}

/** What every target of one run shares. */
interface TargetRun {
  deps: SyncDeps;
  now: Date;
  settings: SyncSettings;
  runEmail: RunEmail;
  includeExternal: boolean;
  lookbackDays: number;
}

/**
 * The run's email against the email marker, once per run: a different one (trimmed, lowercased) is a change, logged
 * in one `warn` line; no marker is no change.
 */
async function runEmailOf(deps: SyncDeps, now: Date, email: string): Promise<RunEmail> {
  const stored = await deps.readEmailMarker();
  if (stored !== null && !sameSyncEmail(stored.email, email)) {
    await emit(deps, now, 'warn', syncEmailChangeSentence(stored.email, email));
  }
  return { email, markerSaved: false };
}

/** Writes the email marker once per run, after its first delivery. Returns the warning suffix of a failed write. */
async function saveEmailMarker(deps: SyncDeps, runEmail: RunEmail): Promise<string> {
  if (runEmail.markerSaved) return '';
  runEmail.markerSaved = true;
  try {
    await deps.writeEmailMarker({ email: runEmail.email });
    return '';
  } catch (err) {
    return ` (warning: sync email marker not saved, the next run compares the email with the one before: ${errorMessage(err)})`;
  }
}

/** Run one target end to end: its own window, report build, delivery and marker move, each
 * resulting in exactly one `emit`. Every session goes out under the run's email; the run's first delivery writes the
 * email marker. The marker moves only when no part was left unbuilt and no session unread. Returns
 * whether the target failed: a delivery of a run with a part not built fails it. */
async function runTarget(run: TargetRun, target: TargetId): Promise<boolean> {
  const { deps, now, runEmail: { email } } = run;
  // A marker that cannot be read (EACCES, EISDIR) fails this target only: the loop in `run`
  // still attempts the next target, so one target's state never blocks another's delivery.
  let window: ReturnType<typeof dailyWindow>;
  try {
    const lastSent = await deps.readMarker(target, now);
    window = dailyWindow(now, lastSent, run.lookbackDays);
  } catch (err) {
    await emit(deps, now, 'fail', `setup ${errorMessage(err)}`, target);
    return true;
  }

  let baseName: string;
  try {
    baseName = exportBaseName(email, now, await deps.installationId());
  } catch (err) {
    await emit(deps, now, 'fail', `export ${errorMessage(err)}`, target);
    return true;
  }

  const files = await buildFiles(deps, { window, email, includeExternal: run.includeExternal, now, baseName });
  if (files.length === 0) {
    const [outcome, rest] = filesLine(files, window.label);
    await emit(deps, now, outcome, rest, target);
    return outcome === 'fail';
  }

  try {
    await deps.deliver(target, run.settings, email, files);
  } catch (err) {
    await emit(deps, now, 'fail', deliveryFailureDetail(target, err), target);
    return true;
  }
  const emailWarning = await saveEmailMarker(deps, run.runEmail);

  // A part not built or a session not read keeps the marker, so the next run covers this window again.
  const keepMarker = files.notBuilt !== undefined || files.warning !== undefined;
  const markerWarning = keepMarker ? '' : await moveMarker(deps, target, now);
  const [outcome, rest] = filesLine(files, window.label, markerWarning + emailWarning);
  await emit(deps, now, outcome, rest, target);
  return outcome === 'fail';
}

/**
 * The outcome and text of a target's line for its built files. With none: `fail export <notBuilt>; <warning>` when
 * either is set, else `skip`, the `leftOut` warning after. With some: `fail export <notBuilt> (sent …)` when a part was
 * not built, else `ok sent …`; the `warning` and `leftOut` warnings after, `markerWarning` last.
 */
function filesLine(files: SyncFiles, windowLabel: string, markerWarning = ''): [Outcome, string] {
  const notRead = files.warning === undefined ? '' : ` (warning: ${files.warning})`;
  const leftOut = files.leftOut === undefined ? '' : ` (warning: ${files.leftOut})`;
  if (files.length === 0) {
    const failed = [files.notBuilt, files.warning].filter((text): text is string => text !== undefined);
    return failed.length === 0
      ? ['skip', `no sessions in window ${windowLabel}${leftOut}`]
      : ['fail', `export ${failed.join('; ')}${leftOut}`];
  }
  const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
  const sent = files.length === 1 ? `${files[0].fileName} ${total}` : `${files.length} files ${total}`;
  const head: [Outcome, string] = files.notBuilt === undefined ? ['ok', `sent ${sent}`] : ['fail', `export ${files.notBuilt} (sent ${sent})`];
  return [head[0], `${head[1]}${notRead}${leftOut}${markerWarning}`];
}

/**
 * `<n> session record(s) left out, fix or remove them: <path> (<why>), …` — every record named. A run that delivers and
 * moves the marker moves it past them, so no later run names them; a run that keeps the marker (a `skip`, or a part not
 * built) leaves them in the window, and the next run names them again.
 */
function leftOutRecordsText(records: LeftOutRecord[]): string {
  const named = records.map((record) => `${record.path} (${record.message})`).join(', ');
  return `${records.length} session record${records.length === 1 ? '' : 's'} left out, fix or remove ${records.length === 1 ? 'it' : 'them'}: ${named}`;
}

/**
 * One target's files: the OTLP files of the analytics folder, then the JSON report. A part that throws is not built
 * and is named in the answer's `notBuilt`; the folder's own `warning` and `leftOut` are carried, and the session
 * records the report left out are added to `leftOut`.
 */
async function buildFiles(
  deps: SyncDeps,
  input: { window: SyncWindow; email: string; includeExternal: boolean; now: Date; baseName: string }
): Promise<SyncFiles> {
  const notBuilt: string[] = [];
  let otlp: SyncFiles = [];
  try {
    otlp = (await deps.buildOtlpFiles(input)) ?? [];
  } catch (err) {
    notBuilt.push(`OTLP files not built, the marker stays and the next run tries them again: ${errorMessage(err)}`);
  }
  let built: SyncReportBuild | null = null;
  try {
    built = await deps.buildReport({ source: deps.source, ...input });
  } catch (err) {
    notBuilt.push(`JSON report not built, the marker stays and the next run tries it again: ${errorMessage(err)}`);
  }
  const { leftOut: records = [], ...report } = built ?? { leftOut: [] };
  const files: SyncFiles = [...otlp, ...('fileName' in report ? [report] : [])];
  if (notBuilt.length > 0) files.notBuilt = notBuilt.join('; ');
  if (otlp.warning !== undefined) files.warning = otlp.warning;
  const leftOut = [...(otlp.leftOut === undefined ? [] : [otlp.leftOut]), ...(records.length === 0 ? [] : [leftOutRecordsText(records)])];
  if (leftOut.length > 0) files.leftOut = leftOut.join('; ');
  return files;
}

/** `<category> <redacted detail>` for a failed delivery. Webhook keeps its existing
 * `export`/`send` split (an `ExportTooLargeError` means the report itself was too large);
 * a git failure is always `send`, with the likely cause's hint appended. */
function deliveryFailureDetail(target: TargetId, err: unknown): string {
  if (target === 'git' && !(err instanceof ExportTooLargeError)) {
    const cause = err instanceof SyncGitError ? err.gitCause : 'other';
    return `send ${errorMessage(err)} — ${gitHint(cause)}`;
  }

  const category = err instanceof ExportTooLargeError ? 'export' : 'send';
  return `${category} ${errorMessage(err)}`;
}

async function run(deps: SyncDeps, now: Date): Promise<number> {
  const settings = await deps.loadSettings();

  if (settings === null) {
    await emit(deps, now, 'fail', `setup ${errorMessage(new SyncTargetMissingError())}`);
    return 1;
  }

  const targets = configuredTargets(settings);
  if (targets.length === 0) {
    await emit(deps, now, 'fail', `setup ${errorMessage(new SyncTargetMissingError())}`);
    return 1;
  }

  // Identity and the include-external policy are preconditions resolved once, before any
  // target runs; any failure here (including an unexpected throw) is a `setup` failure,
  // caught by `runSync`'s outer handler below — and carries no target, since no target has
  // been attempted yet.
  const email = await deps.resolveIdentity();
  const lookbackDays = settings.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const includeExternal = includeExternalFor(settings.includeExternal, deps.platform);
  const runEmail = await runEmailOf(deps, now, email);

  let anyFailed = false;
  for (const target of targets) {
    const failed = await runTarget({ deps, now, settings, runEmail, includeExternal, lookbackDays }, target);
    anyFailed = anyFailed || failed;
  }

  return anyFailed ? 1 : 0;
}

/**
 * The run's one move of the local spool into the analytics folder: a failure is logged and the run goes on with what
 * the folder holds — the move runs again at the next run and in the local daemon.
 */
async function sweepLocalSpool(deps: SyncDeps): Promise<void> {
  try {
    await deps.sweepLocalSpool();
  } catch (err) {
    logger.warn('[analytics-sync] the local spool was not moved into the analytics folder', ...sanitizeLogArgs({ err: errorMessage(err) }));
  }
}

export async function runSync(deps: SyncDeps): Promise<number> {
  // Before the run's time is taken: a session moved now is inside this run's window.
  await sweepLocalSpool(deps);
  const now = deps.now();

  try {
    return await run(deps, now);
  } catch (err) {
    await emit(deps, now, 'fail', `setup ${errorMessage(err)}`);
    return 1;
  }
}

const LOG_DIR_MODE = 0o700;
const LOG_FILE_MODE = 0o600;

/** Append `line` to `~/.codemie/logs/analytics-sync.log` (dir 0700, file 0600). */
export async function appendSyncLog(line: string): Promise<void> {
  const logPath = getCodemiePath('logs', 'analytics-sync.log');
  const logDir = dirname(logPath);
  await mkdir(logDir, { recursive: true, mode: LOG_DIR_MODE });
  await chmod(logDir, LOG_DIR_MODE);
  await appendFile(logPath, `${line}\n`, { mode: LOG_FILE_MODE });
  await chmod(logPath, LOG_FILE_MODE);
}

/** Deliver `reports` to `target`. Only called for a target `configuredTargets` already found
 * present on `settings`, so the "missing settings" branches below are defensive, not a
 * normal path. */
async function deliverToTarget(
  target: TargetId,
  settings: SyncSettings,
  email: string,
  reports: SyncReport[]
): Promise<void> {
  if (target === 'webhook') {
    if (settings.webhookUrl === undefined) {
      throw new SyncTargetMissingError();
    }
    await sendWebhookFiles(settings.webhookUrl, reports);
    return;
  }

  if (settings.git === undefined) {
    throw new SyncTargetMissingError();
  }
  await new GitTarget(settings.git, email, createGitRunner()).deliver(reports);
}

/** Real dependencies for `runSync`: real clock, settings, identity, markers, fs and network. */
export function realSyncDeps(): SyncDeps {
  return {
    now: () => new Date(),
    loadSettings: () => loadSyncSettings(),
    resolveIdentity: () => resolveSyncIdentity(realIdentityDeps),
    installationId: () => exportInstallationId(),
    sweepLocalSpool: moveLocalSpool,
    buildReport: buildSyncReport,
    buildOtlpFiles: (input) => buildOtlpFiles(input),
    deliver: deliverToTarget,
    readMarker: (target: TargetId, now: Date) =>
      target === 'git' ? readMarker(now, gitMarkerPath()) : readMarker(now),
    writeMarker: (target: TargetId, at: Date) =>
      target === 'git' ? writeMarker(at, gitMarkerPath()) : writeMarker(at),
    readEmailMarker: () => readSyncEmailMarker(),
    writeEmailMarker: (marker: SyncEmailMarker) => writeSyncEmailMarker(marker),
    appendLog: appendSyncLog,
    print: (line: string): void => {
      console.log(line);
    },
    platform: process.platform,
    source: new SessionsSource(),
  };
}
