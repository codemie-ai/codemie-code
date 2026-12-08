/**
 * Daily refresh of the LiteLLM price file into the user's cache dir.
 *
 * Runs in the proxy daemon (every 6 h) and in `codemie analytics`, never in a hook process. The
 * download uses the global `fetch`, which the CLI entry points route through the system-proxy
 * dispatcher (installSystemProxyDispatcher), like every other outbound call.
 *
 * - At most one fetch per 24 h, judged by the fetch time kept in `last-fetch.json` beside the
 *   price files (not by a file name's date). After a failure the next try waits 1 h, 2 h, 4 h ...
 *   capped at 24 h, recorded in the same file.
 * - A download is written only when it is usable and passes the jump guard, atomically through a
 *   unique temp name; the newest 3 dated files are kept.
 * - `CODEMIE_PRICES_REFRESH=off` disables the download (and makes readers use the bundled copy).
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { logger } from './logger.js';
import {
  loadBundledLiteLlmPrices,
  litellmCacheDir,
  recheckLiteLlmPrices,
} from './litellm-prices.js';
import {
  cachedLiteLlmFileDate,
  cachedLiteLlmFileName,
  isUsableLiteLlmFile,
  pricesRefreshDisabled,
  type LiteLlmRow,
} from './litellm-rows.js';

export type PriceRefreshResult = 'fresh' | 'updated' | 'failed' | 'disabled';

export interface RefreshLiteLlmPricesOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const LITELLM_PRICES_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const STATE_FILE = 'last-fetch.json';
const DEFAULT_TIMEOUT_MS = 10_000;
const HOUR_MS = 3_600_000;
const FETCH_INTERVAL_MS = 24 * HOUR_MS;
const MAX_BACKOFF_MS = 24 * HOUR_MS;
const KEEP_FILES = 3;
/** The real file is ~5 MB; anything far beyond is not the price file. */
const MAX_BODY_CHARS = 64 * 1024 * 1024;
const JUMP_FACTOR = 10;
const MAX_JUMPS = 5;
const STALE_TMP_MS = HOUR_MS;
const TMP_FILE_RE = /\.tmp$/;

export const REFRESH_INTERVAL_MS = 6 * HOUR_MS;
export const REFRESH_FIRST_RUN_DELAY_MS = 60_000;

interface FetchState {
  /** ISO time of the last successful fetch. */
  lastFetchAt?: string;
  /** Consecutive failures since then. */
  failures?: number;
  /** ISO time before which no new attempt is made. */
  nextAttemptAt?: string;
}

function readState(dir: string): FetchState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf-8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const { lastFetchAt, failures, nextAttemptAt } = parsed as Record<string, unknown>;
    return {
      ...(typeof lastFetchAt === 'string' ? { lastFetchAt } : {}),
      ...(typeof failures === 'number' ? { failures } : {}),
      ...(typeof nextAttemptAt === 'string' ? { nextAttemptAt } : {}),
    };
  } catch {
    return {}; // missing or corrupt: a fetch is allowed
  }
}

function tempName(prefix: string): string {
  return `${prefix}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

/** Writes `contents` to `target` through a unique temp file in the same directory. */
function writeAtomic(dir: string, target: string, contents: string): void {
  const tmp = join(dir, tempName(target.replace(/\.json$/, '')));
  try {
    writeFileSync(tmp, contents, 'utf-8');
    renameSync(tmp, join(dir, target));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function writeState(dir: string, state: FetchState): void {
  try {
    writeAtomic(dir, STATE_FILE, JSON.stringify(state));
  } catch (error) {
    logger.debug('[litellm-prices] cannot record the fetch state', error);
  }
}

/** True while neither the 24 h interval nor a failure backoff blocks a fetch. */
function fetchAllowed(state: FetchState, nowMs: number): boolean {
  const lastFetch = state.lastFetchAt ? Date.parse(state.lastFetchAt) : Number.NaN;
  // A fetch time in the future (clock moved back) must not block fetching until then.
  if (Number.isFinite(lastFetch) && lastFetch <= nowMs && nowMs - lastFetch < FETCH_INTERVAL_MS) return false;
  const nextAttempt = state.nextAttemptAt ? Date.parse(state.nextAttemptAt) : Number.NaN;
  if (Number.isFinite(nextAttempt) && nextAttempt - nowMs > 0 && nextAttempt - nowMs <= MAX_BACKOFF_MS) return false;
  return true;
}

function backoffMs(failures: number): number {
  return Math.min(HOUR_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
}

function recordFailure(dir: string, state: FetchState, now: Date): void {
  const failures = Math.min((state.failures ?? 0) + 1, 64);
  writeState(dir, {
    ...(state.lastFetchAt ? { lastFetchAt: state.lastFetchAt } : {}),
    failures,
    nextAttemptAt: new Date(now.getTime() + backoffMs(failures)).toISOString(),
  });
}

function inputCost(row: LiteLlmRow | undefined): number | undefined {
  const cost = row?.input_cost_per_token;
  return typeof cost === 'number' && cost > 0 ? cost : undefined;
}

/**
 * Number of models present in both files whose `input_cost_per_token` moved by more than x10 either
 * way. A file with more than {@link MAX_JUMPS} of them is a broken upstream, not a price change.
 */
function countPriceJumps(fetched: Record<string, LiteLlmRow>, reference: Record<string, LiteLlmRow>): number {
  let jumps = 0;
  for (const [key, row] of Object.entries(fetched)) {
    const next = inputCost(row);
    const previous = inputCost(Object.hasOwn(reference, key) ? reference[key] : undefined);
    if (next === undefined || previous === undefined) continue;
    const ratio = next / previous;
    if (ratio > JUMP_FACTOR || ratio < 1 / JUMP_FACTOR) jumps++;
  }
  return jumps;
}

/** Keeps the newest {@link KEEP_FILES} dated files and removes orphaned temp files. */
function prune(dir: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const dated = names
    .filter((name) => cachedLiteLlmFileDate(name) !== undefined)
    .sort()
    .reverse();
  for (const name of dated.slice(KEEP_FILES)) {
    rmSync(join(dir, name), { force: true });
  }
  for (const name of names.filter((n) => TMP_FILE_RE.test(n))) {
    try {
      if (nowMs - statSync(join(dir, name)).mtimeMs > STALE_TMP_MS) unlinkSync(join(dir, name));
    } catch {
      // another process removed it first
    }
  }
}

async function download(fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
  const response = await fetchImpl(LITELLM_PRICES_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.text();
  if (body.length > MAX_BODY_CHARS) throw new Error('response too large');
  return JSON.parse(body);
}

/**
 * Refreshes the cached LiteLLM price file when the 24 h interval and any failure backoff allow it.
 * Never throws: every failure is returned as `'failed'` and logged at debug level.
 */
export async function refreshLiteLlmPrices(
  opts: RefreshLiteLlmPricesOptions = {}
): Promise<PriceRefreshResult> {
  if (pricesRefreshDisabled()) return 'disabled';

  const now = opts.now ?? new Date();
  const dir = litellmCacheDir();
  const state = readState(dir);
  if (!fetchAllowed(state, now.getTime())) return 'fresh';

  try {
    mkdirSync(dir, { recursive: true });
    const json = await download(opts.fetchImpl ?? fetch, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!isUsableLiteLlmFile(json)) throw new Error('downloaded file is not a usable price file');

    const jumps = countPriceJumps(json, loadBundledLiteLlmPrices().rows);
    if (jumps > MAX_JUMPS) {
      throw new Error(`rejected: ${jumps} models moved more than x${JUMP_FACTOR} against the bundled copy`);
    }

    const today = now.toISOString().slice(0, 10);
    writeAtomic(dir, cachedLiteLlmFileName(today), JSON.stringify(json));
    writeState(dir, { lastFetchAt: now.toISOString() });
    prune(dir, now.getTime());
    return 'updated';
  } catch (error) {
    logger.debug('[litellm-prices] refresh failed; keeping the current price file', error);
    recordFailure(dir, state, now);
    return 'failed';
  }
}

/**
 * Runs {@link refreshLiteLlmPrices} 60 s after the call, then every 6 h, and re-checks the cache
 * directory after each run so this long-lived process prices with a newer file without a restart.
 * The timers are unref'd. Returns the function that stops them.
 */
export function startLiteLlmPricesRefresh(): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async (): Promise<void> => {
    try {
      await refreshLiteLlmPrices();
      // Also after 'fresh'/'failed': another process may have written the file.
      recheckLiteLlmPrices();
    } catch (error) {
      logger.debug('[litellm-prices] refresh tick failed', error);
    }
    if (!stopped) schedule(REFRESH_INTERVAL_MS);
  };

  const schedule = (delayMs: number): void => {
    timer = setTimeout(() => { void tick(); }, delayMs);
    timer.unref();
  };

  schedule(REFRESH_FIRST_RUN_DELAY_MS);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
