/**
 * `codemie proxy connect --claude-otlp --credential-less --ingest-url <url> [--ingest-header "<Name>: <value>"]`: the arguments, their validation (before
 * anything is written), and the connect itself — the ingest record, Claude Code's settings and the ingest daemon, with
 * no login, profile or prompt. Exits 0 only once the daemon answers `GET <state.url>/health`.
 */
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import chalk from 'chalk';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { isSensitiveKey, sanitizeLogArgs } from '@/utils/security.js';
import { resolveMarkers } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { listSessionIdsStrict, withSpoolSegment } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { createStatus, readStatus } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js';
import { hasPendingData, readSpoolState } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-state.js';
import { withLocalSpool } from '@/cli/commands/shared/analytics-collection/local-spool.js';
import { ingestSpoolSegment } from '@/agents/core/analytics-destination/spool-segment.js';
import { getClaudeSettingsPath } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import {
  FLUSH_INTERVAL_MAX_SECONDS,
  FLUSH_INTERVAL_MIN_SECONDS,
  parseFlushIntervalSeconds,
  readBackgroundChoice,
  storedDestinationPath,
  validIngestUrl,
  writeIngestDestination,
  type IngestDestination,
} from '@/agents/core/analytics-destination/stored-destination.js';
import { ingestHeaderNames, parseIngestHeaders, type IngestHeaders } from '@/agents/core/analytics-destination/ingest-headers.js';
import { CONNECTION_FILE, isDaemonAlive, readConnectionRecord, readState, type DaemonState } from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { DaemonStartTimeoutError } from './daemon-process.js';
import { SHALLOW_TIMEOUT_MS } from './health-check.js';
import { startIngestDaemon, stopIngestDaemon } from './ingest-daemon.js';
import { runClaudeCodeOtlp } from './claude-code-otlp-flow.js';
import type { ConnectOptions, ConnectOutcome } from './connect-orchestrator.js';

/** Exit code (`EX_TEMPFAIL`) returned when `runIngestConnect` fails due to daemon startup or `/health` timeout. */
export const EXIT_CODE_DAEMON_SLOW_START = 75;

/** The credential-less connect arguments, as typed. */
export interface IngestConnectArgs {
  credentialLess: boolean;
  ingestUrl?: string;
  receiverAssignsOwner: boolean;
  project?: string;
  consent?: string;
  /** `--ingest-header` values as typed (`<Name>: <value>`); repeatable. */
  ingestHeaders?: string[];
  /** `--flush-interval-seconds` value as typed on the CLI (positive integer 5..3600). */
  flushIntervalSeconds?: string;
}

/** Whether any argument of the credential-less connect was typed. */
export function ingestArgsGiven(args: IngestConnectArgs | undefined): args is IngestConnectArgs {
  return Boolean(args && (args.credentialLess || args.ingestUrl !== undefined || args.receiverAssignsOwner
    || args.project !== undefined || args.consent !== undefined || (args.ingestHeaders?.length ?? 0) > 0
    || args.flushIntervalSeconds !== undefined));
}

/** The one reason a credential-less connect with these arguments is refused, or `null`. */
export function ingestConnectRejection(opts: ConnectOptions, args: IngestConnectArgs): string | null {
  if (!args.credentialLess || args.ingestUrl === undefined) {
    return '--credential-less and --ingest-url go together, and --project, --consent, --receiver-assigns-owner, --ingest-header and --flush-interval-seconds need both';
  }
  if (!validIngestUrl(args.ingestUrl)) {
    return '--ingest-url must be an http(s) URL without credentials, query or fragment';
  }
  if (!opts.yes) return 'a credential-less connect asks nothing: it needs --yes';
  if (opts.profile !== undefined) return '--profile does not apply to a credential-less connect: no CodeMie login is used';
  const t = opts.targets;
  const other = t.copilotChatOtlp || t.copilotCliOtlp || t.vscode || t.codexDesktop || t.omp
    || opts.explicitRoutes?.claudeDesktop || opts.explicitRoutes?.vscodeClaudeCode;
  if (!t.claudeCodeOtlp || other) return 'a credential-less connect configures Claude Code analytics only (--claude-otlp)';
  if (args.consent !== undefined && args.consent !== 'yes' && args.consent !== 'no') return '--consent must be yes or no';
  if (args.project !== undefined && args.project.trim() === '') return '--project must not be blank';
  if (args.project !== undefined && !args.receiverAssignsOwner) {
    return '--project with --credential-less requires --receiver-assigns-owner (without an owner, nothing would be collected)';
  }
  if (args.flushIntervalSeconds !== undefined && parseFlushIntervalSeconds(args.flushIntervalSeconds) === null) {
    return `--flush-interval-seconds must be an integer between ${FLUSH_INTERVAL_MIN_SECONDS} and ${FLUSH_INTERVAL_MAX_SECONDS}`;
  }
  const headers = parseIngestHeaders(args.ingestHeaders ?? []);
  if (!headers.ok) return headers.reason;
  return null;
}

/** The effective mode, one line: sender, ingest URL, tracked project, consent and owner mode. */
export function ingestModeLine(record: Omit<IngestDestination, 'savedAt'>): string {
  const project = record.project ?? 'none: nothing will be sent';
  const owner = record.receiverAssignsOwner ? 'receiver assigns the owner' : 'no owner: nothing will be sent';
  const names = ingestHeaderNames(record.ingestHeaders);
  const headers = names.length > 0 ? ` | headers: ${names.join(', ')}` : '';
  const flush = record.flushIntervalSeconds !== undefined ? ` | flush: ${record.flushIntervalSeconds}s` : '';
  return `Mode: ingest ${record.ingestUrl} | project: ${project} | consent: ${record.consent ?? 'not recorded'} | owner: ${owner}${headers}${flush}`;
}

const TIMEOUT_ERROR_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'AbortError']);
const TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set(['ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (typeof e.name === 'string' && TIMEOUT_ERROR_NAMES.has(e.name)) return true;
  if (typeof e.code === 'string' && TIMEOUT_ERROR_CODES.has(e.code)) return true;
  return e.cause !== undefined && e.cause !== error && isTimeoutError(e.cause);
}

/** The reason `GET <url>/health` does not answer, or `null` when it does. */
async function healthFailure(url: string): Promise<{ reason: string; timedOut: boolean } | null> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(SHALLOW_TIMEOUT_MS) });
    return res.ok ? null : { reason: `${url}/health answered ${res.status}`, timedOut: false };
  } catch (error) {
    return {
      reason: `${url}/health did not answer (${error instanceof Error ? error.message : String(error)})`,
      timedOut: isTimeoutError(error),
    };
  }
}

/** Removes the login connection record, so no login connection lingers beside the ingest one. */
async function removeConnectionRecord(): Promise<void> {
  try {
    await unlink(CONNECTION_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** A file's bytes, or `null` when it is absent. */
async function readRaw(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A file put back as `raw` was, or removed when it was absent. */
async function restoreRaw(path: string, raw: string | null, mode?: number): Promise<void> {
  if (raw === null) await rm(path, { force: true });
  else await writeFile(path, raw, mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8');
}

interface RollbackSnapshot {
  destination: string | null;
  connection: string | null;
  claudeSettingsPath: string;
  claudeSettings: string | null;
  settingsTouched: boolean;
  previousDaemon: DaemonState | null;
  previousDaemonLive: boolean;
  /** True when this run spawned/replaced the daemon (false when an already-running ingest daemon was adopted). */
  daemonStartedByRun: boolean;
  /** PID of a slow-starting ingest child that timed out before writing its state file, to terminate on rollback. */
  timedOutPid?: number;
}

/** Stops a slow-starting child process by pid so it cannot later overwrite the restored daemon's state file. */
async function terminateTimedOutChild(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw err;
  }
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 50));
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
}

/** Best-effort restart of the daemon that was running before a failed credential-less connect stopped it. */
async function restartPreviousDaemon(previous: DaemonState): Promise<void> {
  if (previous.mode === 'ingest') {
    await startIngestDaemon(previous.port);
    return;
  }
  if (previous.mode === 'local') {
    const { startLocalDaemon } = await import('./local-daemon.js');
    await startLocalDaemon(previous.port);
    return;
  }
  const { isRestartableState, startFromState } = await import('./otlp-cold-start.js');
  if (!isRestartableState(previous)) return;
  await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, () => startFromState(previous, previous.port));
}

/**
 * What a failed connect puts back: stops an ingest daemon only if this run started/replaced it, restores the previous
 * destination record, connection record, and Claude settings snapshot, and restarts any previous live daemon that this
 * run stopped. Best effort: a step that fails is logged, the rest still run.
 */
async function rollback(snapshot: RollbackSnapshot): Promise<void> {
  const shouldStopIngest = snapshot.daemonStartedByRun || !snapshot.previousDaemonLive || snapshot.previousDaemon?.mode !== 'ingest';
  const steps: Array<() => Promise<unknown>> = [
    ...(snapshot.timedOutPid !== undefined ? [() => terminateTimedOutChild(snapshot.timedOutPid!)] : []),
    ...(shouldStopIngest ? [() => stopIngestDaemon()] : []),
    () => restoreRaw(storedDestinationPath(), snapshot.destination, 0o600),
    () => restoreRaw(CONNECTION_FILE, snapshot.connection, 0o600),
    ...(snapshot.settingsTouched ? [() => restoreRaw(snapshot.claudeSettingsPath, snapshot.claudeSettings)] : []),
    ...(snapshot.previousDaemonLive && snapshot.previousDaemon
      ? [async () => {
          if (await isDaemonAlive(snapshot.previousDaemon!)) return;
          await restartPreviousDaemon(snapshot.previousDaemon!);
        }]
      : []),
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      logger.warn('[proxy] Credential-less connect rollback step failed', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    }
  }
}

const AUTH_HEADER_NAME_PATTERN = /(?:authorization|api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password|credential)/i;

/** Whether `url` uses plain `http:` with a non-loopback host (not `localhost`, `*.localhost`, `127.x.x.x`, or `::1`). */
export function isNonLoopbackHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host === 'localhost.' || host.endsWith('.localhost')) return false;
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return false;
    if (/^127(?:\.\d{1,3}){3}$/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Names of ingest headers that appear to carry authentication credentials (values are never returned). */
function authHeaderNames(headers: IngestHeaders | undefined): string[] {
  return ingestHeaderNames(headers).filter((name) => AUTH_HEADER_NAME_PATTERN.test(name) || isSensitiveKey(name));
}

/** Count of sessions in the local spool that still hold undrained or held analytics data. */
async function countPendingLocalSessions(): Promise<number> {
  return withLocalSpool(async () => {
    const ids = await listSessionIdsStrict();
    let pending = 0;
    for (const sessionId of ids) {
      const status = (await readStatus(sessionId)) ?? createStatus();
      const spool = await readSpoolState(sessionId, status);
      if (hasPendingData(spool)) pending += 1;
    }
    return pending;
  });
}

/** Count of sessions in a given ingest spool segment that still hold undrained or held analytics data. */
async function countPendingSegmentSessions(segment: string): Promise<number> {
  return withSpoolSegment(segment, async () => {
    const ids = await listSessionIdsStrict();
    let pending = 0;
    for (const sessionId of ids) {
      const status = (await readStatus(sessionId)) ?? createStatus();
      const spool = await readSpoolState(sessionId, status);
      if (hasPendingData(spool)) pending += 1;
    }
    return pending;
  });
}

/** Warns when reconnecting with different ingest settings leaves pending sessions in the previous segment. */
async function warnStrandedIngestSegment(previousSegment: string): Promise<void> {
  try {
    const pendingSessions = await countPendingSegmentSessions(previousSegment);
    if (pendingSessions <= 0) return;
    logger.warn(
      '[proxy] reconnecting with new ingest settings leaves pending sessions in the previous spool segment',
      ...sanitizeLogArgs({ pendingSessions, previousSegment })
    );
    console.warn(
      chalk.yellow(
        `Warning: ${pendingSessions} pending ingest session(s) remain in previous spool segment ${previousSegment}; ` +
          'they will not be forwarded under the new ingest settings and will expire under retention.'
      )
    );
  } catch (error) {
    logger.debug('[proxy] could not inspect previous ingest spool segment for pending sessions', ...sanitizeLogArgs(error));
  }
}

/**
 * The local folder's half-done moves settled and its spool removed only when no pending (undrained)
 * local spool data remains; pending local analytics are preserved with a warning instead of deleted.
 */
async function settleLocalFolder(): Promise<void> {
  try {
    await withLocalSpool(resolveMarkers);
    const pendingSessions = await countPendingLocalSessions();
    if (pendingSessions > 0) {
      const spoolPath = localSpoolRoot();
      logger.warn(
        '[proxy] preserving local spool with pending analytics data after switching to ingest',
        ...sanitizeLogArgs({ pendingSessions, spoolPath })
      );
      console.warn(
        chalk.yellow(
          `Warning: ${pendingSessions} pending local analytics session(s) remain in ${spoolPath}; ` +
            'the local spool was preserved instead of being deleted.'
        )
      );
      return;
    }
    await rm(localSpoolRoot(), { recursive: true, force: true });
  } catch (error) {
    logger.warn('[proxy] the local spool was not cleaned after the local folder was replaced', ...sanitizeLogArgs(error));
  }
}

const NOTHING_WIRED: ConnectOutcome = { wired: false, targets: new Set() };

function fail(reason: string, exitCode = 1): ConnectOutcome {
  console.error(chalk.red(`✗ ${reason}`));
  process.exitCode = exitCode;
  return NOTHING_WIRED;
}

/**
 * Connects Claude Code's analytics to an ingest URL without a login: the record, then the ingest daemon, then the
 * settings, then the health probe. A refused combination writes nothing. Never prompts and never reads a profile.
 */
export async function runIngestConnect(opts: ConnectOptions, args: IngestConnectArgs): Promise<ConnectOutcome> {
  const rejection = ingestConnectRejection(opts, args);
  if (rejection) return fail(rejection);

  const parsed = parseIngestHeaders(args.ingestHeaders ?? []);
  const headers = parsed.ok ? parsed.headers : {};
  const flushIntervalSeconds =
    args.flushIntervalSeconds !== undefined ? (parseFlushIntervalSeconds(args.flushIntervalSeconds) ?? undefined) : undefined;
  const record: Omit<IngestDestination, 'savedAt'> = {
    ingestUrl: args.ingestUrl as string,
    receiverAssignsOwner: args.receiverAssignsOwner,
    ...(args.project !== undefined && { project: args.project.trim() }),
    ...(args.consent !== undefined && { consent: args.consent as 'yes' | 'no' }),
    ...(Object.keys(headers).length > 0 && { ingestHeaders: headers }),
    ...(flushIntervalSeconds !== undefined && { flushIntervalSeconds }),
  };
  const previousChoice = await readBackgroundChoice();
  const previousDaemon = await readState();
  const previousDaemonLive = Boolean(previousDaemon && (await isDaemonAlive(previousDaemon)));
  const previousConnection = await readConnectionRecord();
  const hasLoginSetup =
    previousChoice.kind === 'project' ||
    previousConnection !== null ||
    (previousDaemonLive && previousDaemon !== null && isProfileDaemon(previousDaemon));
  if (hasLoginSetup && !opts.overwrite) {
    return fail(
      'This machine is connected to a CodeMie login profile or analytics destination. Pass --overwrite to replace it with a credential-less ingest URL.'
    );
  }
  const wasLocalFolder = previousChoice.kind === 'local-folder';
  const previousIngestSegment = previousChoice.kind === 'ingest' ? ingestSpoolSegment(previousChoice.value) : undefined;
  const nextIngestSegment = ingestSpoolSegment(record);
  const flushIntervalChanged =
    previousChoice.kind === 'ingest' && previousChoice.value.flushIntervalSeconds !== record.flushIntervalSeconds;
  const claudeSettingsPath = getClaudeSettingsPath();
  const snapshot: RollbackSnapshot = {
    destination: await readRaw(storedDestinationPath()),
    connection: await readRaw(CONNECTION_FILE),
    claudeSettingsPath,
    claudeSettings: await readRaw(claudeSettingsPath),
    settingsTouched: false,
    previousDaemon,
    previousDaemonLive,
    daemonStartedByRun: false,
  };
  /** A failure after the first write: the machine is put back as it was, then the reason is reported. */
  const failAndRollback = async (reason: string, exitCode = 1): Promise<ConnectOutcome> => {
    await rollback(snapshot);
    return fail(reason, exitCode);
  };

  let state: DaemonState;
  try {
    await writeIngestDestination(record);
    state = flushIntervalChanged ? await startIngestDaemon(undefined, { restart: true }) : await startIngestDaemon();
    snapshot.daemonStartedByRun = !previousDaemonLive || state.pid !== previousDaemon?.pid;
  } catch (error) {
    logger.warn('[proxy] Credential-less connect failed', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    if (error instanceof DaemonStartTimeoutError && error.pid !== undefined) {
      snapshot.timedOutPid = error.pid;
    }
    const exitCode = error instanceof DaemonStartTimeoutError ? EXIT_CODE_DAEMON_SLOW_START : 1;
    return failAndRollback(
      error instanceof ConfigurationError ? error.message : `the ingest daemon was not started: ${error instanceof Error ? error.message : String(error)}`,
      exitCode
    );
  }

  snapshot.settingsTouched = true;
  const written = await runClaudeCodeOtlp({
    overwrite: opts.overwrite,
    scope: record.project !== undefined ? 'project' : 'user',
    daemon: state,
    credentialLess: true,
  });
  if (!written.ok) {
    await rollback(snapshot);
    process.exitCode = 1;
    return NOTHING_WIRED;
  }
  console.log(chalk.cyan(ingestModeLine(record)));
  const authHeaders = authHeaderNames(record.ingestHeaders);
  if (authHeaders.length > 0 && isNonLoopbackHttpUrl(record.ingestUrl)) {
    logger.warn(
      '[proxy] Ingest URL uses plain HTTP on a non-loopback host with authentication headers',
      ...sanitizeLogArgs({ ingestUrl: record.ingestUrl, headers: authHeaders })
    );
    console.warn(
      chalk.yellow(
        `Warning: --ingest-url (${record.ingestUrl}) uses unencrypted http:// on a non-loopback host ` +
          `with authentication header(s) (${authHeaders.join(', ')}). Use https:// outside trusted internal networks.`
      )
    );
  }
  const unhealthy = await healthFailure(state.url);
  if (unhealthy) {
    return failAndRollback(unhealthy.reason, unhealthy.timedOut ? EXIT_CODE_DAEMON_SLOW_START : 1);
  }
  // Connected: only now the login connection record goes, a local folder is settled, and stranded ingest backlog warned.
  await removeConnectionRecord();
  if (wasLocalFolder) await settleLocalFolder();
  if (previousIngestSegment && previousIngestSegment !== nextIngestSegment) {
    await warnStrandedIngestSegment(previousIngestSegment);
  }
  return { wired: true, targets: new Set(['claudeCodeOtlp']) };
}
