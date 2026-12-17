/**
 * The token cache `~/.ms_graph_token_cache.json`, shared with the legacy `msgraph.js` script.
 * Written through `writePrivateJson` (temp file created 0600, chmod, rename); read tolerantly because the legacy
 * script still writes it in place.
 *
 * Security exception: the access and refresh tokens are stored as plaintext JSON (mode 0600), not in CredentialStore,
 * because this file is shared with the legacy `msgraph.js` script and existing sign-ins must keep working (story
 * AC5, NG5). See "Documented exceptions" in .ai-run/guides/security/security-practices.md.
 */

import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writePrivateJson } from '@/cli/commands/analytics/sync/private-file.js';
import { DEFAULT_CLIENT_ID } from '../env.js';

export interface TokenCache {
  access_token: string;
  refresh_token?: string;
  /** Unix seconds. */
  expires_at: number;
  username?: string;
  /** Absent in a cache written by `msgraph.js`; accepted then only for the default client. */
  client_id?: string;
}

export type CacheLookup =
  | { ok: true; cache: TokenCache }
  | { ok: false; reason: 'absent' | 'unreadable' | 'partial' | 'client_mismatch' | 'tenant_mismatch' };

export interface CacheFileOptions {
  /** Cache file; the default is `~/.ms_graph_token_cache.json`. */
  path?: string;
}

export interface ReadCacheOptions extends CacheFileOptions {
  /** Wait before the one re-read after a parse failure (default 150 ms). */
  retryDelayMs?: number;
}

const DEFAULT_RETRY_DELAY_MS = 150;
/** Unix seconds of 9999-12-31: an `expires_at` beyond it (or below zero) was not written as seconds by any client. */
const MAX_EXPIRES_AT_S = 253_402_300_799;

export function defaultCachePath(): string {
  return join(homedir(), '.ms_graph_token_cache.json');
}

type RawRead = { kind: 'absent' } | { kind: 'unparsed' } | { kind: 'parsed'; value: unknown };

async function readRaw(path: string): Promise<RawRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unparsed' };
  }
  try {
    return { kind: 'parsed', value: JSON.parse(text) };
  } catch {
    return { kind: 'unparsed' };
  }
}

function asTokenCache(value: unknown): TokenCache | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.access_token !== 'string' || record.access_token === '') return null;
  if (typeof record.expires_at !== 'number' || !Number.isFinite(record.expires_at)) return null;
  if (record.expires_at < 0 || record.expires_at > MAX_EXPIRES_AT_S) return null;
  const optional = (key: string): string | undefined => (typeof record[key] === 'string' ? (record[key] as string) : undefined);
  const cache: TokenCache = { access_token: record.access_token, expires_at: record.expires_at };
  const refresh = optional('refresh_token');
  const username = optional('username');
  const clientId = optional('client_id');
  if (refresh !== undefined) cache.refresh_token = refresh;
  if (username !== undefined) cache.username = username;
  if (clientId !== undefined) cache.client_id = clientId;
  return cache;
}

/**
 * Read the cache for `clientId`. A cache without `client_id` belongs to the default client only; any other client id,
 * an unreadable file or a partly written one is a failed lookup, never an exception. A parse failure is retried once
 * after a short wait, since the legacy script writes the file non-atomically.
 */
export async function readTokenCache(clientId: string, options: ReadCacheOptions = {}): Promise<CacheLookup> {
  const path = options.path ?? defaultCachePath();
  let raw = await readRaw(path);
  if (raw.kind === 'unparsed') {
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS));
    raw = await readRaw(path);
  }
  if (raw.kind === 'absent') return { ok: false, reason: 'absent' };
  if (raw.kind === 'unparsed') return { ok: false, reason: 'unreadable' };

  const cache = asTokenCache(raw.value);
  if (!cache) return { ok: false, reason: 'partial' };
  if ((cache.client_id ?? DEFAULT_CLIENT_ID) !== clientId) return { ok: false, reason: 'client_mismatch' };
  return { ok: true, cache };
}

export async function writeTokenCache(cache: TokenCache, options: CacheFileOptions = {}): Promise<void> {
  await writePrivateJson(options.path ?? defaultCachePath(), cache);
}

export async function clearTokenCache(options: CacheFileOptions = {}): Promise<void> {
  await rm(options.path ?? defaultCachePath(), { force: true });
}
