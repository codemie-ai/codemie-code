/**
 * Status runner for `codemie analytics sync status`.
 *
 * Reports whether the daily job is installed and actually registered/enabled with the OS
 * scheduler, the current settings (lookback, include-external policy), and a per-target
 * block for each configured delivery target (webhook host only / git repository, redacted)
 * with that target's own last run (or last failure, for git) parsed from the shared run log
 * and its own last successful send/push (its own marker), then, while the email of the last delivery (the email
 * marker) differs from the sync email resolved now, the same sentence the run log's `warn` line carries. A run-log line with no
 * ` target=<id>` suffix is either a run-wide `fail setup` (resolved before any target was
 * chosen), which counts for every target, or a line written by the previous single-target
 * version, which is the webhook's. Every side effect is
 * injected via {@link StatusDeps} so tests run without touching the real scheduler,
 * filesystem or marker.
 *
 * `runStatus` never throws and never calls `process.exit`. "Not installed" and "disabled"
 * are reported, not failures — both exit 0. Only an unreadable/invalid settings file
 * (`SyncConfigError` from `loadSyncSettings`) is a failure: its redacted message is printed
 * and the exit code is non-zero.
 */

import { readFile, stat } from 'fs/promises';

import { getCodemiePath } from '@/utils/paths.js';
import { SyncTargetMissingError } from '@/utils/errors.js';

import { getSyncSettingsPath, loadSyncSettings } from './config-store.js';
import { firstDueAfter, GRACE_MS, gradeTarget } from './grade.js';
import type { Grade } from '../health/contract.js';
import { DAY_MS } from './window.js';
import { lookbackText, webhookHost } from './format.js';
import { readMarker, readSyncEmailMarker, sameSyncEmail, syncEmailChangeSentence, type SyncEmailMarker } from './marker.js';
import { errorMessage, redactSecrets } from './redact.js';
import { reductionStatusText } from './reduction-status.js';
import { readSyncSettingsRaw } from './settings-raw.js';
import type { TargetId } from './run-sync.js';
import { createRealSchedulerDeps, createScheduler, ownedKeptNames, resolveSchedulerName } from './scheduler/index.js';
import { QUERY_TIMEOUT_MS } from './scheduler/exec.js';
import type { JobState, Scheduler, TaskPresence } from './scheduler/index.js';
import { gitMarkerPath } from './targets/git-target.js';
import type { SyncSettings } from './types.js';
import { realIdentityDeps, resolveSyncIdentity } from './identity.js';

/** Every side effect `runStatus` needs, injected so tests run without a real scheduler, fs
 * or clock. `createRealStatusDeps()` below wires the real ones. */
export interface StatusDeps {
  /** Throws on an unreadable/invalid settings file; `null` means "not installed" (no
   * settings file at all). */
  loadSettings(): Promise<SyncSettings | null>;
  /** A scheduler bound to the given OS job name (the resolved one). */
  schedulerFor(name: string): Scheduler;
  /** The settings file as stored, or `null` when there is none; read for the job names a refused uninstall kept. */
  readSettingsRaw(): Promise<string | null>;
  /** When the settings file was last written (the install time); `null` when it cannot be read. Without it a target
   * with no run is never graded stale. */
  settingsMtime?(): Promise<Date | null>;
  /** The run log's full contents, or `null` when the file does not exist (or cannot be
   * read) — status never fails over a missing/unreadable log; it just reports "never". */
  readLog(): Promise<string | null>;
  readMarker(target: TargetId, now: Date): Promise<Date | null>;
  /** The `Prompt reduction:` text (`./reduction-status.ts`); never throws. */
  reductionStatus(): Promise<string>;
  /** The email marker; `null` when there is none or it does not read. */
  readEmailMarker(): Promise<SyncEmailMarker | null>;
  /** The sync email the next run would deliver under; throws when none resolves. */
  resolveIdentity(): Promise<string>;
  now(): Date;
  print(line: string): void;
  /** The lines of the machine's collection, printed after the first line of an installed status; none when absent. */
  collectionLines?(context: { job: Scheduler }): Promise<string[]>;
}

/** One parsed outcome line from the run log. */
export interface LastRun {
  at: string;
  outcome: string;
}

// Matches a run-log line's `<ISO> <outcome> ...` prefix (see `run-sync.ts#formatLogLine`):
// `ok sent <name> <bytes>` | `skip <reason>` | `fail <category> <detail>`, with an optional
// trailing ` target=<id>` (single leading space, very end of line). Lines that don't start
// this way (a `warn` line of a sync email change, legacy collector lines, stack traces) are ignored.
const LAST_RUN_LINE = /^(\S+) ((?:ok sent|skip|fail \w+).*)$/;

// Strips a trailing ` target=<id>` from an already-matched outcome so it never leaks into
// displayed text.
const TARGET_SUFFIX = / target=(webhook|git)$/;

interface ParsedLine extends LastRun {
  /** `'all'` for a run-wide setup failure, which belongs to every configured target. */
  target: TargetId | 'all';
}

/** A line with no ` target=<id>` suffix is a run-wide `fail setup` (no settings, no
 * identity — resolved before any target was chosen), which counts for every target, or a
 * legacy (pre-multi-target) line, which is the webhook's — per the run log's own contract
 * (`run-sync.ts`). */
function parseLine(rawLine: string): ParsedLine | null {
  const match = LAST_RUN_LINE.exec(rawLine.trim());
  if (!match) {
    return null;
  }

  const at = match[1];
  const rest = match[2].trim();
  const suffixMatch = TARGET_SUFFIX.exec(rest);

  if (suffixMatch === null) {
    return { at, outcome: rest, target: rest.startsWith('fail setup') ? 'all' : 'webhook' };
  }

  return { at, outcome: rest.slice(0, suffixMatch.index).trim(), target: suffixMatch[1] as TargetId };
}

function belongsTo(parsed: ParsedLine, target: TargetId): boolean {
  return parsed.target === 'all' || parsed.target === target;
}

/**
 * Find the last line in `log` belonging to `target`, scanning top to bottom so the latest
 * run wins. Returns `null` when no line matches.
 */
export function parseLastRun(log: string, target: TargetId): LastRun | null {
  let last: LastRun | null = null;

  for (const rawLine of log.split('\n')) {
    const parsed = parseLine(rawLine);
    if (parsed !== null && belongsTo(parsed, target)) {
      last = { at: parsed.at, outcome: parsed.outcome };
    }
  }

  return last;
}

/**
 * Find the last `fail ...` line in `log` belonging to `target`, scanning top to bottom.
 * Returns `null` when no failure matches.
 */
export function parseLastFailure(log: string, target: TargetId): LastRun | null {
  let last: LastRun | null = null;

  for (const rawLine of log.split('\n')) {
    const parsed = parseLine(rawLine);
    if (parsed !== null && belongsTo(parsed, target) && parsed.outcome.startsWith('fail')) {
      last = { at: parsed.at, outcome: parsed.outcome };
    }
  }

  return last;
}

/** Turn a parsed outcome (`ok sent ...` | `skip ...` | `fail <category> ...`) into the
 * human text status prints: "sent / skipped / failed", each with its detail. */
function describeOutcome(outcome: string): string {
  if (outcome.startsWith('ok sent')) {
    return `sent (${outcome.slice('ok sent'.length).trim()})`;
  }
  if (outcome.startsWith('skip')) {
    return `skipped (${outcome.slice('skip'.length).trim()})`;
  }
  if (outcome.startsWith('fail')) {
    return `failed (${outcome.slice('fail'.length).trim()})`;
  }
  return outcome;
}

export function lastRunText(lastRun: LastRun | null): string {
  return lastRun === null ? 'never' : `${lastRun.at} — ${describeOutcome(lastRun.outcome)}`;
}

/** The "Last successful send"/"Last successful push" value for `target`: the marker time,
 * `never`, or — when the marker cannot be read (EACCES, EISDIR) —
 * `unknown (<redacted reason>)`, so status reports instead of rejecting. */
async function lastMarkerText(deps: StatusDeps, target: TargetId, now: Date): Promise<string> {
  try {
    const marker = await deps.readMarker(target, now);
    return marker === null ? 'never' : marker.toISOString();
  } catch (err) {
    return `unknown (${errorMessage(err)})`;
  }
}

/** `path` is a normalised posix-relative path within the repo; `undefined` means the repo
 * root, printed as `(repository root)`. */
function gitPathText(path: string | undefined): string {
  return path ?? '(repository root)';
}

/** The grade of `target` from its last run: the one level `sync status` prints and the doctor row draws. */
export async function gradeTargetOf(deps: StatusDeps, settings: SyncSettings, lastRun: LastRun | null, now: Date): Promise<Grade> {
  const mtime = await deps.settingsMtime?.().catch(() => null);
  const firstDue = mtime ? new Date(firstDueAfter(settings.at, mtime).getTime() + GRACE_MS) : undefined;
  return gradeTarget({ lastRun, now, period: DAY_MS, firstDue });
}

const gradeText = ({ level, reason }: Grade): string => (reason === 'ok' ? level : `${level} (${reason})`);

/** Prints the block of each configured delivery target: its last run or failure, its health level and its last successful delivery. */
async function printTargets(deps: StatusDeps, settings: SyncSettings, log: string | null, now: Date): Promise<void> {
  if (settings.webhookUrl !== undefined) {
    const lastRun = log === null ? null : parseLastRun(log, 'webhook');
    const lastSend = await lastMarkerText(deps, 'webhook', now);
    deps.print(`  Webhook:               ${webhookHost(settings.webhookUrl)}`);
    deps.print(`  Last run:              ${lastRunText(lastRun)}`);
    deps.print(`  Webhook health:        ${gradeText(await gradeTargetOf(deps, settings, lastRun, now))}`);
    deps.print(`  Last successful send:  ${lastSend}`);
  }
  if (settings.git !== undefined) {
    const lastRun = log === null ? null : parseLastRun(log, 'git');
    const lastFailure = log === null ? null : parseLastFailure(log, 'git');
    const lastPush = await lastMarkerText(deps, 'git', now);
    deps.print(`  Repository:            ${redactSecrets(settings.git.repoUrl)}`);
    deps.print(`  Branch:                ${settings.git.branch ?? 'default'}`);
    deps.print(`  Path:                  ${gitPathText(settings.git.path)}`);
    deps.print(`  Repository health:     ${gradeText(await gradeTargetOf(deps, settings, lastRun, now))}`);
    deps.print(`  Last successful push:  ${lastPush}`);
    deps.print(`  Last failure:          ${lastRunText(lastFailure)}`);
  }
}

/** The presence of each job a name-only settings file keeps for this home; every probe bounded by `QUERY_TIMEOUT_MS`. */
async function keptPresences(deps: StatusDeps, raw: string | null): Promise<Array<[string, TaskPresence]>> {
  const presences: Array<[string, TaskPresence]> = [];
  for (const name of await ownedKeptNames(raw, (job) => deps.schedulerFor(job).command(QUERY_TIMEOUT_MS))) {
    presences.push([name, await deps.schedulerFor(name).exists(QUERY_TIMEOUT_MS)]);
  }
  return presences;
}

/** Whether a job kept by a refused uninstall is still there: `present` when any is, else `unknown` when any cannot be
 * told, else `absent` (also when none is kept). */
export async function keptPresence(deps: StatusDeps, raw: string | null): Promise<TaskPresence> {
  const all = (await keptPresences(deps, raw)).map(([, presence]) => presence);
  if (all.includes('present')) return 'present';
  return all.includes('unknown') ? 'unknown' : 'absent';
}

/** Prints the status of a machine without settings: the jobs a name-only settings file keeps for this home that are
 * still there, and those whose presence cannot be told, else the install hint. */
async function printNotInstalled(deps: StatusDeps, raw: string | null): Promise<void> {
  const presences = await keptPresences(deps, raw);
  const left = presences.filter(([, presence]) => presence === 'present').map(([name]) => name);
  const unchecked = presences.filter(([, presence]) => presence === 'unknown').map(([name]) => name);
  deps.print('Analytics sync is not installed.');
  const again = 'run `codemie analytics sync uninstall` again.';
  if (left.length > 0) deps.print(`  The OS job ${left.join(', ')} was left by an uninstall the OS refused; ${again}`);
  if (unchecked.length > 0) deps.print(`  The OS job ${unchecked.join(', ')} could not be checked and may still be registered; ${again}`);
  if (left.length === 0 && unchecked.length === 0) deps.print(`  ${new SyncTargetMissingError().message}`);
}

/**
 * Prints whether analytics sync is installed and its job enabled, the settings and each target's last run; without
 * settings, the jobs a refused uninstall left, else the install hint. Answers 1 when the settings file cannot be read
 * or is invalid, else 0.
 */
export async function runStatus(deps: StatusDeps): Promise<number> {
  let settings: SyncSettings | null;
  let raw: string | null = null;
  try {
    settings = await deps.loadSettings();
    if (settings === null) raw = await deps.readSettingsRaw();
  } catch (err) {
    deps.print(`Status failed: ${errorMessage(err)}`);
    return 1;
  }

  if (settings === null) {
    await printNotInstalled(deps, raw);
    return 0;
  }

  const jobName = resolveSchedulerName(settings, process.platform);
  const enabled: JobState = await deps.schedulerFor(jobName).query(QUERY_TIMEOUT_MS);
  const now = deps.now();
  const log = await deps.readLog();

  deps.print(`Analytics sync: ${enabled}`);
  for (const line of (await deps.collectionLines?.({ job: deps.schedulerFor(jobName) })) ?? []) {
    deps.print(line);
  }
  deps.print(`  OS job name:           ${jobName}`);
  if (enabled === 'disabled') {
    deps.print('  The OS job is missing or disabled outside the CLI. Run install again (the command your team lead shared):');
    deps.print('  codemie analytics sync install --webhook-b64 <value> | --webhook <url> | --git-repo <url>');
  }
  if (enabled === 'unchecked') {
    deps.print('  The OS job state could not be checked: the scheduler did not answer (no user session bus, or it timed out).');
    deps.print('  Run `codemie analytics sync status` again from a login session.');
  }
  deps.print(`  Run time:              ${settings.at} local`);
  deps.print(`  Lookback window:       ${lookbackText(settings)}`);
  deps.print(`  Include external:      ${settings.includeExternal}`);
  deps.print(`  Prompt reduction:      ${await deps.reductionStatus()}`);

  await printTargets(deps, settings, log, now);

  // The next run has not delivered under the email resolved now yet: no email resolved, no note.
  const delivered = await deps.readEmailMarker();
  const current = await deps.resolveIdentity().catch(() => null);
  if (delivered !== null && current !== null && !sameSyncEmail(delivered.email, current)) {
    deps.print(`  Note: ${syncEmailChangeSentence(delivered.email, current)}`);
  }

  return 0;
}

async function readSyncLog(): Promise<string | null> {
  try {
    return await readFile(getCodemiePath('logs', 'analytics-sync.log'), 'utf-8');
  } catch {
    // Missing or unreadable log -> "never"; status is best-effort and never fails over it.
    return null;
  }
}

/** Real dependencies for `runStatus`: the real settings store, scheduler query, run log read
 * and marker read, `console.log`, and the status lines of the machine's collection. */
export function createRealStatusDeps(): StatusDeps {
  return {
    collectionLines: async ({ job }) => {
      const { backgroundCollection } = await import('../../shared/analytics-collection/resolve.js');
      const { statusLines } = await backgroundCollection();
      return statusLines ? statusLines({ job, resolveIdentity: () => resolveSyncIdentity(realIdentityDeps) }) : [];
    },
    loadSettings: () => loadSyncSettings(),
    schedulerFor: (name: string) => createScheduler(createRealSchedulerDeps(), name),
    readSettingsRaw: () => readSyncSettingsRaw(),
    settingsMtime: () => stat(getSyncSettingsPath()).then((st) => st.mtime, () => null),
    readLog: readSyncLog,
    readMarker: (target: TargetId, now: Date) => readMarker(now, target === 'git' ? gitMarkerPath() : undefined),
    reductionStatus: reductionStatusText,
    readEmailMarker: () => readSyncEmailMarker(),
    resolveIdentity: () => resolveSyncIdentity(realIdentityDeps),
    now: () => new Date(),
    print: (line: string): void => {
      console.log(line);
    }
  };
}
