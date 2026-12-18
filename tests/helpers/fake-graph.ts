/**
 * Fake Microsoft Graph for the `codemie msgraph` integration tests.
 *
 * `startFakeGraph()` opens a loopback http server inside the test process; it records every request and answers
 * from replies registered per method and path. `spawnMsgraph()` runs `bin/codemie.js` as an async child process
 * (never `spawnSync`, which would block the event loop the fake runs on) with a temp HOME holding a 0600 token
 * cache and `CODEMIE_MSGRAPH_TEST_GRAPH` pointing at the fake.
 */

import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SCOPES } from '../../src/cli/commands/msgraph/auth/scopes.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_BIN = join(REPO_ROOT, 'bin', 'codemie.js');

export const TEST_GRAPH_ENV = 'CODEMIE_MSGRAPH_TEST_GRAPH';

export interface RecordedRequest {
  method: string;
  /** Path and query exactly as received, e.g. `/v1.0/me?$select=id`. */
  url: string;
  /** Path without the query. */
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  /** Serialised as JSON. */
  json?: unknown;
  /** Sent as is (when no `json`). */
  text?: string;
}

export type ReplySpec = FakeReply | ((request: RecordedRequest, index: number) => FakeReply);

export interface FakeGraph {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** Every request received, in order, matched or not. */
  readonly requests: RecordedRequest[];
  /**
   * Script replies for `method` + `path` (no query). One reply is repeated for every request; an array is consumed
   * in order and its last entry repeats. A request nothing is scripted for gets a 404 Graph error.
   */
  on(method: string, path: string, reply: ReplySpec | readonly ReplySpec[]): FakeGraph;
  close(): Promise<void>;
}

const PLANNER_REJECTED = /(^|&)\$(top|select|filter|orderby|expand)=/;

export async function startFakeGraph(): Promise<FakeGraph> {
  const requests: RecordedRequest[] = [];
  const scripts = new Map<string, { replies: readonly ReplySpec[]; served: number }>();

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '/';
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url,
        path: url.split('?')[0],
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const script = scripts.get(`${recorded.method} ${recorded.path}`);
      let reply: FakeReply = { status: 404, json: { error: { code: 'itemNotFound', message: 'not scripted' } } };
      if (recorded.path.includes('/planner') && PLANNER_REJECTED.test(decodeURIComponent(url.split('?')[1] ?? ''))) {
        // Planner ignores OData options and answers 400 to them; the CLI must not send any.
        reply = { status: 400, json: { error: { code: 'badRequest', message: 'Planner does not support OData query options.' } } };
      } else if (script) {
        const index = script.served++;
        const spec = script.replies[Math.min(index, script.replies.length - 1)];
        reply = typeof spec === 'function' ? spec(recorded, index) : spec;
      }
      const body = reply.json !== undefined ? JSON.stringify(reply.json) : (reply.text ?? '');
      res.writeHead(reply.status ?? 200, {
        ...(reply.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...reply.headers,
      });
      res.end(body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const graph: FakeGraph = {
    origin,
    requests,
    on(method, path, reply) {
      scripts.set(`${method.toUpperCase()} ${path}`, { replies: Array.isArray(reply) ? reply : [reply as ReplySpec], served: 0 });
      return graph;
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
  return graph;
}

/** An unsigned JWT-shaped token whose payload is `claims`; the CLI only reads the payload. */
export function fakeJwt(claims: Record<string, unknown> = {}): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {
    upn: 'fake.user@example.com',
    tid: '00000000-0000-0000-0000-000000000001',
    oid: '00000000-0000-0000-0000-000000000002',
    scp: DEFAULT_SCOPES.join(' '),
    ...claims,
  };
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.fake-signature`;
}

export interface MsgraphHome {
  /** Temp HOME holding the token cache. */
  home: string;
  cachePath: string;
  /** The fake access token written to the cache (undefined when no cache was written). */
  token?: string;
  cleanup(): void;
}

export interface MsgraphHomeOptions {
  /** Token claims merged over the defaults (`scp: ...` here limits the granted scopes). */
  claims?: Record<string, unknown>;
  /** Seconds until the cached token expires (default 3600). */
  expiresInS?: number;
  /** False writes no cache file. */
  cache?: boolean;
}

export function createMsgraphHome(options: MsgraphHomeOptions = {}): MsgraphHome {
  const root = mkdtempSync(join(tmpdir(), 'msgraph-home-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const cachePath = join(home, '.ms_graph_token_cache.json');
  let token: string | undefined;
  if (options.cache !== false) {
    token = fakeJwt(options.claims);
    writeFileSync(
      cachePath,
      JSON.stringify({
        access_token: token,
        refresh_token: 'fake-refresh-token',
        expires_at: Math.floor(Date.now() / 1000) + (options.expiresInS ?? 3600),
        username: 'fake.user@example.com',
      }),
      { mode: 0o600 }
    );
    chmodSync(cachePath, 0o600);
  }
  return { home, cachePath, token, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

export interface SpawnMsgraphOptions {
  /** Arguments after `msgraph`, e.g. `['me', '--json']`. */
  args: string[];
  /** The fake to talk to; sets CODEMIE_MSGRAPH_TEST_GRAPH to its origin unless `env` overrides it. */
  graph?: FakeGraph;
  /** An existing home; by default a fresh one with a valid cache is created and removed afterwards. */
  home?: MsgraphHome;
  homeOptions?: MsgraphHomeOptions;
  /** Extra variables; `undefined` deletes one. */
  env?: Record<string, string | undefined>;
  /** Working directory of the child (default: the test process's). */
  cwd?: string;
  /** Kill the child after this long (default 30 s). */
  timeoutMs?: number;
}

export interface SpawnMsgraphResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The exact argv the child got (after `bin/codemie.js`), for argv-leak assertions. */
  argv: string[];
  /** The fake access token in the cache, if any. */
  token?: string;
}

/** Run `codemie msgraph <args>` against `dist/` in a temp HOME. Run `npm run build` first. */
export async function spawnMsgraph(options: SpawnMsgraphOptions): Promise<SpawnMsgraphResult> {
  const home = options.home ?? createMsgraphHome(options.homeOptions);
  const argv = ['msgraph', ...options.args];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('CODEMIE_') || key === 'VITEST') delete env[key];
  Object.assign(env, {
    HOME: home.home,
    USERPROFILE: home.home,
    CODEMIE_HOME: join(home.home, '.codemie'),
    NO_COLOR: '1',
  });
  if (options.graph) env[TEST_GRAPH_ENV] = options.graph.origin;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  try {
    return await new Promise<SpawnMsgraphResult>((done, fail) => {
      const child = spawn(process.execPath, [CLI_BIN, ...argv], { env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`codemie msgraph timed out: ${argv.join(' ')}`));
      }, options.timeoutMs ?? 30_000);
      child.stdout.on('data', (d: Buffer) => (stdout += d));
      child.stderr.on('data', (d: Buffer) => (stderr += d));
      child.on('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ code, stdout, stderr, argv, token: home.token });
      });
    });
  } finally {
    if (!options.home) home.cleanup();
  }
}
