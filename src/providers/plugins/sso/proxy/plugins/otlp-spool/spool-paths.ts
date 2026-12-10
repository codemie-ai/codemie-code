import { AsyncLocalStorage } from 'node:async_hooks';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';

/** The spool directory an analytics plugin named at its start; none in a process that starts no analytics plugin. */
let namedRoot: string | undefined;

/** The proxy's spool directory, `~/.codemie/proxy/otlp-spool`. */
export function proxySpoolRoot(): string {
  return getCodemiePath('proxy', 'otlp-spool');
}

/**
 * Names the spool directory of this process. Called by an analytics plugin as the first statement of its
 * `onProxyStart`, and by nothing else.
 */
export function useSpoolRoot(dir: string): void {
  namedRoot = dir;
}

/** The destination segment the current async call chain reads and writes, set by `withSpoolSegment`. */
const segmentScope = new AsyncLocalStorage<string>();

/** The spool root the current async call chain reads and writes, set by `withSpoolRoot`. */
const rootScope = new AsyncLocalStorage<string>();

/**
 * The spool root itself, never a segment of it: the one `withSpoolRoot` set for this async call chain, else the one an
 * analytics plugin named, else the proxy's (a CLI process that starts no plugin reads the proxy's spool).
 */
export function spoolBaseRoot(): string {
  return rootScope.getStore() ?? namedRoot ?? proxySpoolRoot();
}

/**
 * Runs `fn` with the spool root `dir`: for a CLI process that works on a spool other than the proxy's (the local
 * spool) without renaming the process's own root.
 */
export function withSpoolRoot<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  return rootScope.run(dir, fn);
}

/**
 * Directory where the OTLP analytics spool files of the current call are stored: the segment `withSpoolSegment` set
 * for this async call chain (`<base>/<segment>`), else the spool root itself.
 */
export function spoolRoot(): string {
  const segment = segmentScope.getStore();
  return segment ? join(spoolBaseRoot(), segment) : spoolBaseRoot();
}

/**
 * Runs `fn` with every spool path (`spoolRoot`, `streamFile`, `statusFile`, the epoch) resolved inside the destination
 * segment `segment` — a name from `spoolSegment()`, never a path.
 */
export function withSpoolSegment<T>(segment: string, fn: () => Promise<T>): Promise<T> {
  return segmentScope.run(segment, fn);
}

/** The segment `withSpoolSegment` set for the current async call chain; undefined at the spool root. */
export function currentSpoolSegment(): string | undefined {
  return segmentScope.getStore();
}

/** The destination segments present under the spool root: its subdirectories, never a file. Empty when unreadable. */
export async function listSpoolSegments(): Promise<string[]> {
  try {
    const entries = await readdir(spoolBaseRoot(), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The record of the destination a session was first spooled with, at the spool root (never inside a segment). */
export function destinationRecordFile(sessionId: string): string {
  return join(spoolBaseRoot(), sessionId + DESTINATION_EXT);
}

/** OTEL binary streams (protobuf payloads produced by the agent runtime). */
export const OTEL_STREAMS = ['logs', 'metrics', 'traces'] as const;
export type OtelStream = (typeof OTEL_STREAMS)[number];

/** JSON/NDJSON counterpart of each OTEL signal — masked exports produced by the http/json proxy path. */
export const OTEL_JSON_STREAMS = ['logsJson', 'metricsJson', 'tracesJson'] as const;
export type OtelJsonStream = (typeof OTEL_JSON_STREAMS)[number];

/** Signal -> JSON stream id (ingestion handler picks the spool target from the request's signal). */
export const OTEL_JSON_STREAM_BY_SIGNAL: Record<OtelStream, OtelJsonStream> = {
  logs: 'logsJson',
  metrics: 'metricsJson',
  traces: 'tracesJson',
};

/** JSON stream id -> signal (forwarder picks the backend endpoint from the stream it is sending). */
export const OTEL_SIGNAL_BY_JSON_STREAM: Record<OtelJsonStream, OtelStream> = {
  logsJson: 'logs',
  metricsJson: 'metrics',
  tracesJson: 'traces',
};

/** Every spool stream, in a stable order. */
export const SPOOL_STREAMS = ['hooks', ...OTEL_STREAMS, ...OTEL_JSON_STREAMS] as const;
export type SpoolStream = (typeof SPOOL_STREAMS)[number];

const STREAM_EXT: Record<SpoolStream, string> = {
  hooks: '.hooks.ndjson',
  logs: '.otel_logs.bin',
  metrics: '.otel_metrics.bin',
  traces: '.otel_traces.bin',
  logsJson: '.otel_logs.ndjson',
  metricsJson: '.otel_metrics.ndjson',
  tracesJson: '.otel_traces.ndjson',
};

export const STATUS_EXT = '.status';
/** Not a spool artifact: `listSessionIds` and the sweep never see it. */
export const DESTINATION_EXT = '.destination.json';

/** Spool data file for one stream of a session. */
export function streamFile(sessionId: string, stream: SpoolStream): string {
  return join(spoolRoot(), sessionId + STREAM_EXT[stream]);
}

/** Delivery bookkeeping file for a session. */
export function statusFile(sessionId: string): string {
  return join(spoolRoot(), sessionId + STATUS_EXT);
}

const ALL_SUFFIXES: readonly string[] = [STATUS_EXT, ...Object.values(STREAM_EXT)];

/**
 * All session ids currently present in the spool root.
 *
 * Derived from any spool artifact (data or status) so that a session whose
 * producer crashed before writing a status file is still discoverable.
 */
export async function listSessionIds(): Promise<string[]> {
  try {
    return await listSessionIdsStrict();
  } catch {
    return [];
  }
}

/** Like `listSessionIds`, but only a missing spool root is empty; any other read failure is thrown. */
export async function listSessionIdsStrict(): Promise<string[]> {
  return sessionIdsOf(spoolRoot());
}

/**
 * The session ids present in the spool directory `root`, named by path: for a reader of a spool that is not this
 * process's own (the local analytics spool, read by a CLI process), which must not rename the process's root to read
 * it. Empty when `root` is missing or unreadable.
 */
export async function listSessionIdsIn(root: string): Promise<string[]> {
  try {
    return await sessionIdsOf(root);
  } catch {
    return [];
  }
}

async function sessionIdsOf(root: string): Promise<string[]> {
  let entries: string[];
  try {
    // Files only: a destination segment (a subdirectory) is never a session, whatever its name.
    entries = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // spool root may not exist yet
    throw err;
  }

  const ids = new Set<string>();
  for (const entry of entries) {
    const suffix = ALL_SUFFIXES.find((suffix) => entry.length > suffix.length && entry.endsWith(suffix));
    if (suffix) ids.add(entry.slice(0, -suffix.length));
  }
  return [...ids];
}
