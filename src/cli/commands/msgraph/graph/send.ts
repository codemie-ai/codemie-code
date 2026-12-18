/**
 * The one core send of every Graph call: three body kinds (JSON, text, bytes), two auth kinds (bearer, or a
 * pre-authorised `uploadUrl`), retry per contract, a command-wide deadline and write-outcome classification.
 * Nothing here logs; a pre-authorised URL is never placed in an error.
 */

import type { MsgraphEnv } from '../env.js';
import { MsgraphError, invalidInput, notSignedIn } from '../errors.js';
import { validateNextLink } from './target.js';

export interface TokenSource {
  /** A valid access token; `forceRefresh` renews the one the server just rejected. */
  getToken(options?: { forceRefresh?: boolean }): Promise<string>;
}

export type SendBody =
  | { kind: 'json'; value: unknown }
  | { kind: 'text'; text: string; contentType?: string }
  | { kind: 'bytes'; data: Uint8Array; contentType?: string; headers?: Readonly<Record<string, string>> };

export interface SendRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** Bearer auth: a target from `buildTarget`/`validateNextLink`. */
  url?: URL;
  /** Pre-authorised auth: an absolute upload URL, used exactly as returned, no bearer, 429 retry only. */
  uploadUrl?: string;
  body?: SendBody;
  /** `Accept` header (default `application/json`). */
  accept?: string;
  /** How to read the answer (default `json`). */
  responseAs?: 'json' | 'text' | 'bytes';
  /** A POST that only reads (search): retried on 503 like a GET. */
  isRead?: boolean;
  headers?: Readonly<Record<string, string>>;
}

export interface GraphResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON, text or bytes per `responseAs`; undefined for an empty body. */
  data: unknown;
}

export interface PageOptions {
  /** Stop once this many items are collected. */
  limit: number;
  /** Hard page cap (default 100). */
  maxPages?: number;
  headers?: Readonly<Record<string, string>>;
}

export interface PageResult<T> {
  items: T[];
  /** Validated continuation, set when more items exist beyond `limit`. */
  nextLink?: URL;
  /** `@odata.count` when Graph sent it. */
  total?: number;
  /** True when items were left out (cut at `limit`, whether or not a continuation exists). */
  more: boolean;
}

/** A 2xx download answer, read chunk by chunk; each chunk re-arms the idle timeout. */
export interface DownloadBody {
  chunks: AsyncIterable<Uint8Array>;
  /** Bytes the server announced; undefined when absent, invalid or counting an encoded body. */
  contentLength?: number;
}

export type DownloadConsumer = (body: DownloadBody) => Promise<void>;

export interface GraphClient {
  readonly env: MsgraphEnv;
  send(request: SendRequest): Promise<GraphResponse>;
  getJson<T>(url: URL, headers?: Readonly<Record<string, string>>): Promise<T>;
  getText(url: URL, accept?: string): Promise<string>;
  page<T>(url: URL, options: PageOptions): Promise<PageResult<T>>;
  /** Streams a file's bytes to `consume`; resolves once it has. 429/503 on the bearer hop are retried before any byte. */
  download(url: URL, consume: DownloadConsumer): Promise<void>;
  /** Milliseconds left in the command deadline. */
  remainingMs(): number;
}

export interface GraphClientDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** One first attempt plus three retries (AC23). */
export const MAX_TRIES = 4;
const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_WAITS_MS: readonly number[] = [2000, 4000];
const DEFAULT_MAX_PAGES = 100;
const MAX_REDIRECTS = 5;
export const OUTCOME_UNKNOWN_HINT = 'Check Sent Items, the chat or the calendar before trying again; the request was not repeated.';

class DeadlineHit extends Error {}

const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** The wait `Retry-After` asks for, as delay seconds or an HTTP date, capped at 60 s; a default backoff without one. */
export function retryAfterMs(header: string | null, tryIndex: number, nowMs: number = Date.now()): number {
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) return Math.min(Number.parseInt(value, 10) * 1000, MAX_RETRY_AFTER_MS);
  // Only the HTTP-date form (IMF-fixdate): Date.parse alone would read "1.5" as a date in 2001.
  const at = HTTP_DATE.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isFinite(at)) return Math.min(Math.max(at - nowMs, 0), MAX_RETRY_AFTER_MS);
  return DEFAULT_WAITS_MS[Math.min(tryIndex, DEFAULT_WAITS_MS.length - 1)];
}

/** The announced size, unless absent, invalid or counting an encoded (compressed) body. */
function announcedLength(headers: Headers): number | undefined {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return undefined;
  const value = headers.get('content-length')?.trim() ?? '';
  const length = /^\d+$/.test(value) ? Number.parseInt(value, 10) : undefined;
  return length !== undefined && Number.isSafeInteger(length) ? length : undefined;
}

/** A read failure the timeout did not cause is a network error, as for every other call; a timeout abort stays raw. */
async function* readChunks(body: ReadableStream<Uint8Array> | null, onChunk: () => void, aborted: () => boolean): AsyncGenerator<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  try {
    for (;;) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (error) {
        if (aborted()) throw error;
        throw new MsgraphError('graph_error', 'The request to Graph could not be completed (network error).');
      }
      const { done, value } = result;
      if (done) return;
      onChunk();
      yield value;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

function graphMessage(status: number, data: unknown): string {
  const message = (data as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof message === 'string' && message ? `Graph answered ${status}: ${message.slice(0, 300)}` : `Graph answered ${status}.`;
}

function unknownOutcome(reason: string, status?: number): MsgraphError {
  return new MsgraphError('graph_error', `The outcome of this write is unknown (${reason}).`, {
    hint: OUTCOME_UNKNOWN_HINT,
    outcomeUnknown: true,
    status,
  });
}

export function createGraphClient(env: MsgraphEnv, tokens: TokenSource, deps: GraphClientDeps = {}): GraphClient {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadlineAt = now() + env.totalTimeoutMs;
  const remainingMs = (): number => deadlineAt - now();

  /**
   * Called before an attempt is made, so a write stopped here was not sent: every earlier attempt of it ended in a
   * definite refusal (401, 429), never in an unknown outcome.
   */
  function checkDeadline(isWrite: boolean): void {
    if (remainingMs() <= 0) {
      throw new MsgraphError(
        'graph_error',
        isWrite ? 'The command time limit was reached before the write was sent; nothing was sent.' : 'The command time limit was reached before Graph answered.'
      );
    }
  }

  async function waitBeforeRetry(waitMs: number, status: number): Promise<void> {
    if (waitMs > remainingMs()) {
      throw new MsgraphError(
        'graph_error',
        `Graph answered ${status} and asked to wait ${Math.round(waitMs / 1000)} s, but only ${Math.max(0, Math.round(remainingMs() / 1000))} s of the command time remain.`
      );
    }
    await sleep(waitMs);
  }

  function composeHeaders(request: SendRequest, token: string | undefined): Headers {
    const headers = new Headers();
    headers.set('Accept', request.accept ?? 'application/json');
    if (token !== undefined && request.url) {
      headers.set('Authorization', `Bearer ${token}`);
      const extraPrefer = request.headers?.Prefer ?? request.headers?.prefer;
      headers.set('Prefer', ['outlook.timezone="UTC"', extraPrefer].filter(Boolean).join(', '));
      if (request.url.searchParams.has('$search') || request.url.searchParams.has('$count')) {
        headers.set('ConsistencyLevel', 'eventual');
      }
    }
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      if (key.toLowerCase() !== 'prefer') headers.set(key, value);
    }
    const body = request.body;
    if (body?.kind === 'json') headers.set('Content-Type', 'application/json');
    else if (body?.kind === 'text') headers.set('Content-Type', body.contentType ?? 'text/plain');
    else if (body?.kind === 'bytes') {
      headers.set('Content-Type', body.contentType ?? 'application/octet-stream');
      for (const [key, value] of Object.entries(body.headers ?? {})) headers.set(key, value);
    }
    return headers;
  }

  function encodeBody(body: SendBody | undefined): string | Uint8Array | undefined {
    if (!body) return undefined;
    if (body.kind === 'json') return JSON.stringify(body.value);
    if (body.kind === 'text') return body.text;
    return body.data;
  }

  /** One attempt: idle timeout (reset on every chunk), cut to the command deadline. */
  async function attempt(
    target: string,
    init: RequestInit,
    responseAs: 'json' | 'text' | 'bytes',
    isWrite: boolean,
    redirect: 'error' | 'manual',
    consume?: DownloadConsumer
  ): Promise<GraphResponse> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineCut = false;
    const arm = (): void => {
      clearTimeout(timer);
      const left = remainingMs();
      deadlineCut = left <= env.requestTimeoutMs;
      timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(env.requestTimeoutMs, left)));
    };
    arm();
    let consuming = false;
    try {
      const response = await doFetch(target, { ...init, redirect, signal: controller.signal });
      if (consume && response.status >= 200 && response.status < 300) {
        consuming = true;
        try {
          await consume({ chunks: readChunks(response.body, arm, () => controller.signal.aborted), contentLength: announcedLength(response.headers) });
        } finally {
          // A consumer that stopped before reading leaves the body unlocked: release the connection now.
          if (response.body && !response.body.locked) response.body.cancel().catch(() => undefined);
        }
        return { status: response.status, headers: response.headers, data: undefined };
      }
      const chunks: Uint8Array[] = [];
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          arm();
        }
      }
      const bytes = Buffer.concat(chunks);
      let data: unknown;
      if (responseAs === 'bytes') data = bytes;
      else if (bytes.length > 0) {
        const text = bytes.toString('utf8');
        if (responseAs === 'text') data = text;
        else {
          try {
            data = JSON.parse(text);
          } catch {
            data = undefined;
          }
        }
      }
      return { status: response.status, headers: response.headers, data };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      // A consumer failure that is not an abort surfaces as it is; an abort maps to the timeout below.
      if (error instanceof MsgraphError || (consuming && !timedOut)) throw error;
      if (isWrite) throw unknownOutcome(timedOut ? (deadlineCut ? 'the command time limit was reached' : 'the request timed out') : 'the connection failed');
      if (timedOut && deadlineCut) throw new DeadlineHit();
      throw new MsgraphError('graph_error', timedOut ? 'The request to Graph timed out.' : 'The request to Graph could not be completed (network error).');
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(request: SendRequest): Promise<GraphResponse> {
    const preauthorised = request.uploadUrl !== undefined;
    if (preauthorised === (request.url !== undefined)) throw invalidInput('A request needs exactly one of a target and an upload URL.');
    let target: string;
    if (preauthorised) {
      let parsed: URL;
      try {
        parsed = new URL(request.uploadUrl as string);
      } catch {
        throw invalidInput('The upload URL is not a URL.');
      }
      if (parsed.protocol !== 'https:' && parsed.origin !== env.graphOrigin) throw invalidInput('The upload URL must be https.');
      // Under the fake-Graph switch every request stays on the fake server, upload sessions included.
      if (!env.loginAllowed && parsed.origin !== env.graphOrigin) throw invalidInput('Under CODEMIE_MSGRAPH_TEST_GRAPH an upload URL must point at the fake server.');
      target = parsed.href;
    } else {
      target = (request.url as URL).href;
    }
    const isWrite = preauthorised || (request.method !== 'GET' && request.isRead !== true);
    const responseAs = request.responseAs ?? 'json';
    const label = preauthorised ? 'upload request' : `${request.method} ${(request.url as URL).pathname}`;
    let refreshed = false;
    let tries = 0;

    for (;;) {
      checkDeadline(isWrite);
      const token = preauthorised ? undefined : await tokens.getToken(refreshed ? { forceRefresh: true } : undefined);
      const headers = composeHeaders(request, token);
      let response: GraphResponse;
      try {
        response = await attempt(
          target,
          { method: request.method, headers, body: encodeBody(request.body) as RequestInit['body'] },
          responseAs,
          isWrite,
          'error'
        );
      } catch (error) {
        if (error instanceof DeadlineHit) throw new MsgraphError('graph_error', `${label}: the command time limit was reached.`);
        throw error;
      }
      const { status } = response;
      if (status >= 200 && status < 300) return response;

      if (status === 401 && !preauthorised) {
        if (refreshed) throw notSignedIn('Graph rejected the sign-in again after a refresh.');
        refreshed = true;
        continue;
      }

      tries += 1;
      const retryable = status === 429 || (status === 503 && !isWrite && !preauthorised);
      if (retryable && tries < MAX_TRIES) {
        await waitBeforeRetry(retryAfterMs(response.headers.get('retry-after'), tries - 1, now()), status);
        continue;
      }
      if (isWrite && status >= 500) throw unknownOutcome(`Graph answered ${status}`, status);
      const failureData = responseAs === 'json' ? response.data : undefined;
      throw new MsgraphError('graph_error', preauthorised ? `The upload request failed with ${status}.` : `${label}: ${graphMessage(status, failureData)}`, {
        status,
      });
    }
  }

  /** A GET whose answer must be a JSON object; an empty or unreadable 2xx body is a `graph_error`, never undefined. */
  async function getJson<T>(url: URL, headers?: Readonly<Record<string, string>>): Promise<T> {
    const response = await send({ method: 'GET', url, headers });
    if (response.data === null || typeof response.data !== 'object') {
      throw new MsgraphError('graph_error', `GET ${url.pathname}: Graph answered ${response.status} without a JSON body.`, { status: response.status });
    }
    return response.data as T;
  }

  async function getText(url: URL, accept = 'text/plain'): Promise<string> {
    const response = await send({ method: 'GET', url, accept, responseAs: 'text' });
    return typeof response.data === 'string' ? response.data : '';
  }

  async function page<T>(url: URL, options: PageOptions): Promise<PageResult<T>> {
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const seen = new Set<string>();
    const items: T[] = [];
    let total: number | undefined;
    let current: URL | undefined = url;
    for (let pages = 0; current; pages += 1) {
      if (pages >= maxPages) throw new MsgraphError('graph_error', `Stopped after ${maxPages} pages; use a narrower query.`);
      if (seen.has(current.href)) throw new MsgraphError('graph_error', 'Graph returned a continuation loop; stopped paging.');
      seen.add(current.href);
      checkDeadline(false);
      const body = await getJson<{ value?: T[]; '@odata.nextLink'?: string; '@odata.count'?: number }>(current, options.headers);
      if (typeof body?.['@odata.count'] === 'number') total ??= body['@odata.count'];
      items.push(...(body?.value ?? []));
      const link = body?.['@odata.nextLink'];
      const next: URL | undefined = link ? validateNextLink(env, link) : undefined;
      if (items.length >= options.limit) {
        // A page cut part way has no resumable link: its nextLink starts after the whole page, skipping the rest of it.
        const cutMidPage = items.length > options.limit;
        return { items: items.slice(0, options.limit), nextLink: cutMidPage ? undefined : next, total, more: next !== undefined || cutMidPage };
      }
      current = next;
    }
    return { items, total, more: false };
  }

  async function download(url: URL, consume: DownloadConsumer): Promise<void> {
    let target = url.href;
    let bearer = true;
    let tries = 0;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      checkDeadline(false);
      const headers = new Headers({ Accept: '*/*' });
      if (bearer) headers.set('Authorization', `Bearer ${await tokens.getToken()}`);
      let response: GraphResponse;
      try {
        response = await attempt(target, { method: 'GET', headers }, 'bytes', false, 'manual', consume);
      } catch (error) {
        if (error instanceof DeadlineHit) throw new MsgraphError('graph_error', 'The command time limit was reached.');
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new MsgraphError('graph_error', 'A download redirect had no location.');
        const next = new URL(location, target);
        if (next.protocol !== 'https:' && next.origin !== env.graphOrigin) throw new MsgraphError('graph_error', 'A download redirect pointed to a non-https URL.');
        target = next.href;
        bearer = false;
        continue;
      }
      if (response.status >= 200 && response.status < 300) return;
      tries += 1;
      if (bearer && (response.status === 429 || response.status === 503) && tries < MAX_TRIES) {
        await waitBeforeRetry(retryAfterMs(response.headers.get('retry-after'), tries - 1, now()), response.status);
        hop -= 1;
        continue;
      }
      throw new MsgraphError('graph_error', `The download failed with ${response.status}.`, { status: response.status });
    }
    throw new MsgraphError('graph_error', 'Too many download redirects.');
  }

  return { env, send, getJson, getText, page, download, remainingMs };
}

