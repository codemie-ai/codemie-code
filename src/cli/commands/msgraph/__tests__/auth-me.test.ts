/**
 * Groups `auth` and `me` through commander, with the sink, cache and Graph replaced. AC4 and AC6.
 * @group unit
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import type { OutputSink } from '../output.js';
import { registerAuthGroup } from '../groups/auth.js';
import { registerMeGroup } from '../groups/me.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

describe('auth and me groups', () => {
  let dir: string;
  let cachePath: string;
  let token: string;
  const env = (canPrompt: boolean): MsgraphEnv => resolveMsgraphEnv({ CODEMIE_MSGRAPH_TENANT: 'contoso.example' }, canPrompt);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'msgraph-auth-me-'));
    cachePath = join(dir, 'cache.json');
    token = makeJwt({ upn: 'a@b.example', tid: 'tenant-1', oid: 'oid-1', amr: ['pwd', 'mfa'], scp: 'User.Read Mail.Read' });
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  function writeCache(): void {
    writeFileSync(
      cachePath,
      JSON.stringify({ access_token: token, refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, username: 'a@b.example' })
    );
  }

  async function run(args: string[], canPrompt = false): Promise<{ sink: ReturnType<typeof makeSink>; openBrowser: ReturnType<typeof vi.fn>; fetchMock: ReturnType<typeof vi.fn> }> {
    const sink = makeSink();
    const openBrowser = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'u1', displayName: 'A B', mail: 'a@b.example', userPrincipalName: 'a@b.example', jobTitle: 'Dev', secretRaw: 'x' }), { status: 200 }));
    const deps = { env: env(canPrompt), sink, fetch: fetchMock as unknown as typeof fetch, login: { cachePath, openBrowser } };
    const program = new Command().exitOverride();
    const msgraph = program.command('msgraph');
    registerAuthGroup(msgraph, deps);
    registerMeGroup(msgraph, deps);
    await program.parseAsync(['msgraph', ...args], { from: 'user' });
    return { sink, openBrowser, fetchMock };
  }

  it('auth status shows account, client id, tenant and expiry (AC4)', async () => {
    writeCache();
    const { sink } = await run(['auth', 'status']);
    expect(sink.out).toContain('a@b.example');
    expect(sink.out).toContain('3d7688c6-f449-4d04-8b0d-57d94818e922');
    expect(sink.out).toContain('contoso.example');
    expect(sink.out).toMatch(/Expires/i);
    expect(sink.out).not.toContain(token);
  });

  it('auth status --json has a stable shape', async () => {
    writeCache();
    const { sink } = await run(['auth', 'status', '--json']);
    const doc = JSON.parse(sink.out) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(['account', 'client_id', 'tenant', 'authority', 'expires_at', 'expired']);
    // The tenant the token was issued in, next to the configured authority.
    expect(doc).toMatchObject({ tenant: 'tenant-1', authority: 'contoso.example' });
  });

  it('auth claims prints upn, tenant, oid, deviceid, amr and scopes', async () => {
    writeCache();
    const { sink } = await run(['auth', 'claims', '--json']);
    expect(JSON.parse(sink.out)).toEqual({
      upn: 'a@b.example',
      tenant: 'tenant-1',
      oid: 'oid-1',
      deviceid: null,
      join_type: null,
      mdm_compliance_url: null,
      issued_at: null,
      expires_at: null,
      amr: ['pwd', 'mfa'],
      scopes: ['User.Read', 'Mail.Read'],
    });
  });

  it('auth logout under the fake-Graph switch leaves a real Microsoft sign-in, and removes a fixture one', async () => {
    const fake = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:9' }, false);
    for (const [accessToken, kept] of [
      [makeJwt({ aud: '00000003-0000-0000-c000-000000000000' }), true],
      ['opaque-token', true],
      [makeJwt({ upn: 'a@b.example' }), false],
    ] as const) {
      process.exitCode = undefined;
      writeFileSync(cachePath, JSON.stringify({ access_token: accessToken, refresh_token: 'r', expires_at: 1, username: 'a@b.example' }));
      const program = new Command().exitOverride();
      const sink = makeSink();
      registerAuthGroup(program.command('msgraph'), { env: fake, sink, login: { cachePath } });
      await program.parseAsync(['msgraph', 'auth', 'logout'], { from: 'user' });
      expect(existsSync(cachePath)).toBe(kept);
      expect(process.exitCode).toBe(kept ? 1 : undefined);
      if (kept) expect(sink.err).toMatch(/real Microsoft sign-in/);
    }
  });

  it('auth logout --json reports the result as JSON', async () => {
    writeCache();
    const { sink } = await run(['auth', 'logout', '--json']);
    expect(JSON.parse(sink.out)).toEqual({ status: 'signed_out' });
  });

  it('auth logout removes the cache', async () => {
    writeCache();
    await run(['auth', 'logout']);
    const { sink } = await run(['auth', 'status']);
    expect(process.exitCode).toBe(2);
    expect(sink.err).toContain('codemie msgraph auth login');
  });

  it('me --json prints the stable shape without raw Graph fields (AC9)', async () => {
    writeCache();
    const { sink } = await run(['me', '--json']);
    expect(JSON.parse(sink.out)).toEqual({ id: 'u1', name: 'A B', email: 'a@b.example', upn: 'a@b.example', job_title: 'Dev', department: null, office: null });
  });

  it('me --fields keeps only the listed fields and rejects unknown ones', async () => {
    writeCache();
    expect(JSON.parse((await run(['me', '--json', '--fields', 'id,name'])).sink.out)).toEqual({ id: 'u1', name: 'A B' });
    const bad = await run(['me', '--json', '--fields', 'nope']);
    expect(process.exitCode).toBe(1);
    expect(bad.sink.out).toContain('invalid_input');
  });

  it('a data command with no token and no prompt never opens the browser, exit 2 with the hint (AC6)', async () => {
    const { sink, openBrowser, fetchMock } = await run(['me'], false);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    expect(sink.err).toContain('codemie msgraph auth login');
  });
});
