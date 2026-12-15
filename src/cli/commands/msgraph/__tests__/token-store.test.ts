/**
 * The shared token cache ~/.ms_graph_token_cache.json (AC3, AC4, AC5).
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearTokenCache, readTokenCache, writeTokenCache, type TokenCache } from '../auth/token-store.js';
import { DEFAULT_CLIENT_ID } from '../env.js';

const OTHER_CLIENT = '99999999-9999-9999-9999-999999999999';

describe('token cache', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'msgraph-cache-'));
    path = join(dir, '.ms_graph_token_cache.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const legacy = { access_token: 'at', refresh_token: 'rt', expires_at: 2_000_000_000, username: 'a@b.c' };

  it('accepts a legacy cache without client_id for the default client (AC3)', async () => {
    await writeFile(path, JSON.stringify(legacy));
    const result = await readTokenCache(DEFAULT_CLIENT_ID, { path });
    expect(result).toEqual({ ok: true, cache: legacy });
  });

  it('treats a cache without client_id as not signed in for a non-default client (AC5)', async () => {
    await writeFile(path, JSON.stringify(legacy));
    expect(await readTokenCache(OTHER_CLIENT, { path })).toEqual({ ok: false, reason: 'client_mismatch' });
  });

  it('treats a client_id mismatch as not signed in (AC5)', async () => {
    await writeFile(path, JSON.stringify({ ...legacy, client_id: OTHER_CLIENT }));
    expect(await readTokenCache(DEFAULT_CLIENT_ID, { path })).toEqual({ ok: false, reason: 'client_mismatch' });
  });

  it('accepts a matching client_id', async () => {
    await writeFile(path, JSON.stringify({ ...legacy, client_id: OTHER_CLIENT }));
    const result = await readTokenCache(OTHER_CLIENT, { path });
    expect(result).toMatchObject({ ok: true, cache: { client_id: OTHER_CLIENT } });
  });

  it('reports an absent file', async () => {
    expect(await readTokenCache(DEFAULT_CLIENT_ID, { path })).toEqual({ ok: false, reason: 'absent' });
  });

  it('reports a partly written file as unreadable after one re-read', async () => {
    await writeFile(path, '{"access_token":"at","refresh_tok');
    const started = Date.now();
    const result = await readTokenCache(DEFAULT_CLIENT_ID, { path, retryDelayMs: 40 });
    expect(result).toEqual({ ok: false, reason: 'unreadable' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it('recovers when the second read finds the finished file', async () => {
    await writeFile(path, '{"access_token":"at","refresh_tok');
    setTimeout(() => void writeFile(path, JSON.stringify(legacy)), 20);
    const result = await readTokenCache(DEFAULT_CLIENT_ID, { path, retryDelayMs: 150 });
    expect(result).toEqual({ ok: true, cache: legacy });
  });

  it.each([
    ['no access token', { refresh_token: 'rt', expires_at: 1 }],
    ['an empty access token', { access_token: '', expires_at: 1 }],
    ['no expiry', { access_token: 'at' }],
    ['a non-numeric expiry', { access_token: 'at', expires_at: 'soon' }],
    ['an expiry past year 9999 (CR-014)', { access_token: 'at', expires_at: 1e300 }],
    ['a negative expiry', { access_token: 'at', expires_at: -5 }],
    ['a JSON array', []],
  ])('treats a file with %s as partial', async (_label, body) => {
    await writeFile(path, JSON.stringify(body));
    expect(await readTokenCache(DEFAULT_CLIENT_ID, { path })).toEqual({ ok: false, reason: 'partial' });
  });

  it('writes the cache at mode 0600 with client_id, also over a wider-mode file (AC4)', async () => {
    const cache: TokenCache = { ...legacy, client_id: DEFAULT_CLIENT_ID };
    await writeFile(path, '{}', { mode: 0o644 });
    await chmod(path, 0o644);

    await writeTokenCache(cache, { path });

    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(cache);
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it('creates a new file at mode 0600 and leaves no temp file behind (AC4)', async () => {
    await writeTokenCache({ ...legacy, client_id: DEFAULT_CLIENT_ID }, { path });
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dir)).toEqual(['.ms_graph_token_cache.json']);
  });

  it('clears the cache and tolerates an absent one', async () => {
    await writeFile(path, JSON.stringify(legacy));
    await clearTokenCache({ path });
    expect(await readTokenCache(DEFAULT_CLIENT_ID, { path })).toEqual({ ok: false, reason: 'absent' });
    await expect(clearTokenCache({ path })).resolves.toBeUndefined();
  });
});
