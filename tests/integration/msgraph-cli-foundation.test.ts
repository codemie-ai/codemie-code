/**
 * `codemie msgraph` foundation, end to end: the real CLI (`bin/codemie.js` against `dist/`) talking to a loopback
 * fake Graph. Covers AC20 (429 retry), AC22 (fake-Graph switch) and AC23 (no token in output or argv).
 * Run `npm run build` first.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeGraph, spawnMsgraph, type FakeGraph } from '../helpers/fake-graph.js';

const ME = {
  id: 'user-1',
  displayName: 'Fake User',
  mail: 'fake.user@example.com',
  userPrincipalName: 'fake.user@example.com',
  jobTitle: 'Engineer',
};

describe('msgraph foundation (fake Graph)', () => {
  let graph: FakeGraph;

  beforeAll(async () => {
    graph = await startFakeGraph();
  });
  afterAll(async () => {
    await graph.close();
  });
  beforeEach(() => {
    graph.requests.length = 0;
    graph.on('GET', '/v1.0/me', { json: ME });
  });

  it('sends every request of `me` to the fake and prints the stable shape (AC22)', async () => {
    const result = await spawnMsgraph({ graph, args: ['me', '--json'] });
    expect(result.code).toBe(0);
    expect(graph.requests.length).toBeGreaterThan(0);
    expect(graph.requests.every((r) => r.path === '/v1.0/me')).toBe(true);
    expect(graph.requests[0].headers.authorization).toBe(`Bearer ${result.token}`);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 'user-1', name: 'Fake User', email: 'fake.user@example.com' });
  });

  it.each(['http://example.com', 'https://127.0.0.1:9', 'http://127.0.0.1.evil.example', 'http://user@127.0.0.1:9', 'http://127.0.0.1:9/v1.0'])(
    'refuses the non-loopback value %s with no request (AC22)',
    async (value) => {
      const result = await spawnMsgraph({ args: ['me'], env: { CODEMIE_MSGRAPH_TEST_GRAPH: value } });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/loopback/);
      expect(graph.requests).toHaveLength(0);
    }
  );

  it('reports a refused value as the JSON error document on stdout when --json is given', async () => {
    const result = await spawnMsgraph({ args: ['me', '--json'], env: { CODEMIE_MSGRAPH_TEST_GRAPH: 'http://example.com' } });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error', error: { code: 'invalid_input', message: expect.stringMatching(/loopback/) } });
    expect(graph.requests).toHaveLength(0);
  });

  it('refuses `auth login` under the fake-Graph switch with no request (AC22)', async () => {
    const result = await spawnMsgraph({ graph, args: ['auth', 'login'] });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/not available/);
    expect(graph.requests).toHaveLength(0);
  });

  it('retries a 429 once Retry-After has passed and then succeeds (AC20)', async () => {
    graph.on('GET', '/v1.0/me', [{ status: 429, headers: { 'Retry-After': '1' }, json: { error: { code: 'TooManyRequests' } } }, { json: ME }]);
    const started = Date.now();
    const result = await spawnMsgraph({ graph, args: ['me', '--json'] });
    expect(result.code).toBe(0);
    expect(graph.requests).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('gives up after repeated 429 with a clear error (AC20)', async () => {
    graph.on('GET', '/v1.0/me', { status: 429, headers: { 'Retry-After': '0' }, json: { error: { code: 'TooManyRequests' } } });
    const result = await spawnMsgraph({ graph, args: ['me'] });
    expect(result.code).toBe(1);
    expect(graph.requests.length).toBeGreaterThanOrEqual(3);
    expect(graph.requests.length).toBeLessThanOrEqual(4);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('exits 2 not_signed_in with the login hint and no request when there is no token (AC6)', async () => {
    const result = await spawnMsgraph({ graph, args: ['me'], homeOptions: { cache: false } });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('codemie msgraph auth login');
    expect(graph.requests).toHaveLength(0);
  });

  it('never prints or passes the token in stdout, stderr or argv (AC23)', async () => {
    const token = { value: '' };
    for (const args of [['me', '--json'], ['me'], ['auth', 'status'], ['auth', 'claims'], ['auth', 'status', '--json']]) {
      const result = await spawnMsgraph({ graph, args });
      token.value = result.token ?? '';
      expect(token.value).not.toBe('');
      expect(result.stdout).not.toContain(token.value);
      expect(result.stderr).not.toContain(token.value);
      expect(result.argv.join(' ')).not.toContain(token.value);
    }
    // A rejected token (401 twice) must not leak into the error output either.
    graph.on('GET', '/v1.0/me', { status: 401, json: { error: { code: 'InvalidAuthenticationToken', message: 'expired' } } });
    const rejected = await spawnMsgraph({ graph, args: ['me'] });
    expect(rejected.code).toBe(2);
    expect(rejected.stdout + rejected.stderr).not.toContain(token.value);
  });
});
