/**
 * `codemie proxy connect --claude-otlp --credential-less --ingest-url <url> [--ingest-header "<Name>: <value>"]`: the arguments, their validation (before
 * anything is written), and the connect itself — the ingest record, Claude Code's settings and the ingest daemon, with
 * no login, profile or prompt. Exits 0 only once the daemon answers `GET <state.url>/health`.
 */
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import chalk from 'chalk';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { resolveMarkers } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { withLocalSpool } from '@/cli/commands/shared/analytics-collection/local-spool.js';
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
import { ingestHeaderNames, parseIngestHeaders } from '@/agents/core/analytics-destination/ingest-headers.js';
import { CONNECTION_FILE, type DaemonState } from './daemon-manager.js';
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
async function restoreRaw(path: string, raw: string | null): Promise<void> {
  if (raw === null) await rm(path, { force: true });
  else await writeFile(path, raw, { encoding: 'utf-8', mode: 0o600 });
}

/**
 * What a failed connect puts back: the previous destination record and connection record, and no ingest daemon of this
 * run. Best effort: a step that fails is logged, the rest still run.
 */
async function rollback(previous: { destination: string | null; connection: string | null }): Promise<void> {
  const steps: Array<() => Promise<unknown>> = [
    () => stopIngestDaemon(),
    () => restoreRaw(storedDestinationPath(), previous.destination),
    () => restoreRaw(CONNECTION_FILE, previous.connection),
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      logger.warn('[proxy] Credential-less connect rollback step failed', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    }
  }
}

/** The local folder's half-done moves settled and its spool removed, once the ingest record has replaced it. */
async function settleLocalFolder(): Promise<void> {
  try {
    await withLocalSpool(resolveMarkers);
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
  const wasLocalFolder = previousChoice.kind === 'local-folder';
  const flushIntervalChanged =
    previousChoice.kind === 'ingest' && previousChoice.value.flushIntervalSeconds !== record.flushIntervalSeconds;
  const previous = { destination: await readRaw(storedDestinationPath()), connection: await readRaw(CONNECTION_FILE) };
  /** A failure after the first write: the machine is put back as it was, then the reason is reported. */
  const failAndRollback = async (reason: string, exitCode = 1): Promise<ConnectOutcome> => {
    await rollback(previous);
    return fail(reason, exitCode);
  };

  let state: DaemonState;
  try {
    await writeIngestDestination(record);
    state = flushIntervalChanged ? await startIngestDaemon(undefined, { restart: true }) : await startIngestDaemon();
  } catch (error) {
    logger.warn('[proxy] Credential-less connect failed', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    const exitCode = error instanceof DaemonStartTimeoutError ? EXIT_CODE_DAEMON_SLOW_START : 1;
    return failAndRollback(
      error instanceof ConfigurationError ? error.message : `the ingest daemon was not started: ${error instanceof Error ? error.message : String(error)}`,
      exitCode
    );
  }

  const written = await runClaudeCodeOtlp({
    overwrite: opts.overwrite,
    scope: record.project !== undefined ? 'project' : 'user',
    daemon: state,
    credentialLess: true,
  });
  if (!written.ok) {
    await rollback(previous);
    process.exitCode = 1;
    return NOTHING_WIRED;
  }
  console.log(chalk.cyan(ingestModeLine(record)));
  const unhealthy = await healthFailure(state.url);
  if (unhealthy) {
    return failAndRollback(unhealthy.reason, unhealthy.timedOut ? EXIT_CODE_DAEMON_SLOW_START : 1);
  }
  // Connected: only now the login connection record goes and a local folder is settled.
  await removeConnectionRecord();
  if (wasLocalFolder) await settleLocalFolder();
  return { wired: true, targets: new Set(['claudeCodeOtlp']) };
}
