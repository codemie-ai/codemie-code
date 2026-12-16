/**
 * The Claude analytics skill script after a JWT-only SSO login.
 *
 * WHY: on deployments whose reverse proxy strips cookies, an SSO login stores only the JWT record
 * (`credentials/jwt-<storage key>.enc`). Every consumer of the login must then authenticate to the
 * CodeMie backend with `authorization: Bearer <jwt>`. The analytics skill script
 * (`skills/codemie-analytics/scripts/analytics-cli.js`) is a standalone Node script that reads the
 * credential files itself.
 *
 * Runs the real `storeSSOAuth` against the real file credential store (keytar mocked away) in an
 * isolated CODEMIE_HOME, then spawns the script with `node` against an in-process mock CodeMie API.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The keychain is the boundary: the login lives in the file store the script can read.
vi.mock('keytar', () => {
  throw new Error('no keychain in this test');
});
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

// Absolute path built from this file's URL, so it is a valid native path on Windows as well.
const ANALYTICS_CLI = fileURLToPath(
  new URL('../../src/agents/plugins/claude/plugin/skills/codemie-analytics/scripts/analytics-cli.js', import.meta.url)
);
const SCRIPT_TIMEOUT_MS = 20_000;

/** Unsigned JWT with the given expiry (ms); nothing in this flow verifies the signature. */
function makeJwt(expMs: number): string {
  const enc = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ sub: 'user-1', exp: Math.floor(expMs / 1000) })}.sig`;
}

interface Captured {
  method: string;
  url: string;
  authorization: string | undefined;
  cookie: string | undefined;
}

interface MockApi {
  origin: string;
  requests: Captured[];
  close: () => Promise<void>;
}

/** Records every request and answers each with an empty JSON object. */
async function startMockApi(): Promise<MockApi> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ScriptResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the script with the current Node binary (no shell), killing it after SCRIPT_TIMEOUT_MS. */
function runAnalyticsCli(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<ScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ANALYTICS_CLI, ...args], { env, cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`analytics-cli.js did not exit within ${SCRIPT_TIMEOUT_MS} ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, SCRIPT_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('Claude analytics skill script with a JWT-only SSO login', () => {
  let tempHome: string | undefined;
  let previousHome: string | undefined;
  let api: MockApi | undefined;
  let clearSSOAuth: ((url: string) => Promise<void>) | undefined;
  let token: string;

  // Setup runs outside the tests, so a broken setup fails the suite rather than a single test.
  beforeAll(async () => {
    // Captured before any change, so afterAll restores it even when a later step throws.
    previousHome = process.env.CODEMIE_HOME;
    expect(existsSync(ANALYTICS_CLI), ANALYTICS_CLI).toBe(true);
    tempHome = await mkdtemp(join(tmpdir(), 'codemie-analytics-jwt-'));
    // The credential store fixes its directory on first import: set the home, then import it.
    process.env.CODEMIE_HOME = tempHome;
    api = await startMockApi();

    const auth = await import('@/providers/plugins/sso/auth/index.js');
    clearSSOAuth = auth.clearSSOAuth;
    token = makeJwt(Date.now() + 60 * 60 * 1000);
    const stored = await auth.storeSSOAuth(
      { success: true, apiUrl: `${api.origin}/code-assistant-api`, jwt: token },
      api.origin
    );
    // A JWT-only login: only the JWT record is stored for this URL.
    expect(stored?.type).toBe('jwt');
  });

  beforeEach(() => {
    api?.requests.splice(0);
  });

  afterAll(async () => {
    if (api && clearSSOAuth) await clearSSOAuth(api.origin);
    await api?.close();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    if (tempHome) await rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function runSummaries(): Promise<ScriptResult> {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEMIE_HOME: tempHome, CODEMIE_URL: api!.origin };
    delete env.CODEMIE_API_KEY;
    // cwd is the isolated home, so no project-local .codemie config is picked up.
    return runAnalyticsCli(['summaries'], env, tempHome!);
  }

  function summariesRequests(): Captured[] {
    return api!.requests.filter((r) => r.url.split('?')[0].endsWith('/v1/analytics/summaries'));
  }

  // @case sso-plugin-authenticate-requests-with_TC_014
  it('sends the stored SSO JWT as a bearer token to the CodeMie API and exits 0', async () => {
    const result = await runSummaries();

    expect(result.code, `stderr: ${result.stderr}`).toBe(0);
    const summaries = summariesRequests();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].authorization).toBe(`Bearer ${token}`);
    // The stored API path is kept once the origin matches.
    expect(summaries[0].url.startsWith('/code-assistant-api/v1/analytics/summaries')).toBe(true);
  });

  it('sends no request anywhere when the stored JWT apiUrl is on another origin than the configured stand', async () => {
    const stand = await startMockApi();
    const foreign = await startMockApi();
    try {
      const auth = await import('@/providers/plugins/sso/auth/index.js');
      // A JWT stored under the stand's URL whose apiUrl names a different origin.
      const stored = await auth.storeSSOAuth(
        { success: true, apiUrl: `${foreign.origin}/code-assistant-api`, jwt: token },
        stand.origin
      );
      expect(stored?.type).toBe('jwt');

      const env: NodeJS.ProcessEnv = { ...process.env, CODEMIE_HOME: tempHome, CODEMIE_URL: stand.origin };
      delete env.CODEMIE_API_KEY;
      const result = await runAnalyticsCli(['summaries'], env, tempHome!);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('No CodeMie credentials found');
      expect(result.stdout + result.stderr).not.toContain(token);
      expect(stand.requests).toHaveLength(0);
      expect(foreign.requests).toHaveLength(0);
      expect(api!.requests).toHaveLength(0);
    } finally {
      await clearSSOAuth?.(stand.origin);
      await stand.close();
      await foreign.close();
    }
  });
});
