/**
 * `codemie proxy analytics consent revoke` against a live background daemon that reports this CLI's own version but
 * predates the project-level consent answer (its state carries no consent protocol marker).
 *
 * WHY: the version comparison alone judges such a daemon current, so the CLI used to delegate the refusal to it, print
 * the withdrawal as done, and leave a process running that still reads only the old all-folders agreement and keeps
 * sending the queued personal-subscription session. The CLI has to replace that daemon BEFORE it stores and confirms the
 * "no".
 *
 * What runs for real: the built CLI (`bin/codemie.js`) in a child process over an isolated CODEMIE_HOME / HOME, its
 * identity lookup against a loopback backend, the real stop of the running daemon and the real built daemon
 * (`dist/bin/proxy-daemon.js`) that starts in its place. What stands in: the old daemon itself, a plain loopback process
 * registered in `proxy-daemon.json` with this CLI's version and no consent protocol, because that build is not part of
 * this checkout. The stand-in sends nothing, so this test proves the replacement and its order, not what the old build
 * publishes.
 *
 * Requires dist/ built (`npm run build`); without it the suite skips.
 * Run: npx vitest run --project cli tests/integration/consent-revoke-pre-upgrade-daemon.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The keychain is the boundary: the test's login goes to the file store only, never into the developer's keychain.
vi.mock('keytar', () => {
  throw new Error('no keychain in this test');
});
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAEMON_DIST = join(REPO_ROOT, 'dist', 'bin', 'proxy-daemon.js');
const BIN = join(REPO_ROOT, 'bin', 'codemie.js');
const CLI_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;

const PROJECT = 'consent-upgrade-project';
const OWNER_EMAIL = 'consent-upgrade-user@example.com';
const PROFILE = 'consent-upgrade';
const GATEWAY_KEY = 'codemie-proxy';
const REVOKE_TIMEOUT_MS = 45_000;

/**
 * The stand-in for a running daemon. Listens on a loopback port it writes to `portFile`, answers `/health` like a
 * proxy, and writes the time to `seenFile` the first time the consent answers file exists while it runs: a process
 * that is still alive when the "no" is stored is one that could act on a stale view of it.
 */
const STAND_IN_SOURCE = `
const http = require('node:http');
const fs = require('node:fs');
const [portFile, answersFile, seenFile] = process.argv.slice(1);
const server = http.createServer((req, res) => {
  const { port } = server.address();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', port, pid: process.pid }));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
setInterval(() => {
  if (!fs.existsSync(seenFile) && fs.existsSync(answersFile)) fs.writeFileSync(seenFile, String(Date.now()));
}, 20);
`;

interface Backend {
  origin: string;
  requests: string[];
  close: () => Promise<void>;
}

/** A loopback backend: `/v1/user` names the account, every other path gets an empty JSON object. */
async function startBackend(): Promise<Backend> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      const isUser = (req.url ?? '').split('?')[0].endsWith('/v1/user');
      res.end(JSON.stringify(isUser ? { email: OWNER_EMAIL, applications: [PROJECT], applications_admin: [] } : {}));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(50);
  }
  return condition();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const unsigned = (claims: object): string =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

describe.skipIf(!existsSync(DAEMON_DIST) || process.platform === 'win32')('consent revoke with a same-version daemon that predates the project answer', () => {
  let root: string;
  let codemieHome: string;
  let userHome: string;
  let workDir: string;
  let backend: Backend;
  let standIn: ChildProcess | undefined;
  const savedHome = process.env.CODEMIE_HOME;

  const statePath = (): string => join(codemieHome, 'proxy-daemon.json');
  const answersPath = (): string => join(codemieHome, 'project-consent.json');
  const seenPath = (): string => join(root, 'stand-in-saw-answers');
  const readState = (): Record<string, unknown> => JSON.parse(readFileSync(statePath(), 'utf-8')) as Record<string, unknown>;
  const storedAnswer = (): string | undefined => {
    if (!existsSync(answersPath())) return undefined;
    return (JSON.parse(readFileSync(answersPath(), 'utf-8')) as { answers: Array<{ answer: string }> }).answers[0]?.answer;
  };

  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codemie-consent-upgrade-')));
    codemieHome = join(root, 'codemie-home');
    userHome = join(root, 'user-home');
    workDir = join(root, 'work');
    for (const dir of [codemieHome, join(userHome, '.claude'), workDir]) mkdirSync(dir, { recursive: true });
    backend = await startBackend();

    // The credential store fixes its directory on first import: set the home, then import it.
    process.env.CODEMIE_HOME = codemieHome;
    const auth = await import('@/providers/plugins/sso/auth/index.js');
    const stored = await auth.storeSSOAuth(
      { success: true, apiUrl: `${backend.origin}/code-assistant-api`, jwt: unsigned({ sub: 'u1', email: OWNER_EMAIL, exp: Math.floor(Date.now() / 1000) + 3600 }) },
      backend.origin
    );
    expect(stored?.type).toBe('jwt');

    // The profile the replacement daemon starts on.
    writeFileSync(join(codemieHome, 'codemie-cli.config.json'), JSON.stringify({
      version: 2,
      activeProfile: PROFILE,
      profiles: {
        [PROFILE]: { name: PROFILE, provider: 'ai-run-sso', baseUrl: `${backend.origin}/code-assistant-api`, codeMieUrl: backend.origin },
      },
    }, null, 2));
  }, 30_000);

  afterAll(async () => {
    await backend?.close();
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** The background destination `proxy connect` saved, and the old all-folders agreement stored beside it. */
  async function seedDestinationAndLegacyConsent(): Promise<void> {
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const environmentUrl = `${backend.origin}/code-assistant-api`;
    writeFileSync(join(codemieHome, 'background-destination.json'), JSON.stringify({
      version: 1, project: PROJECT, environmentUrl, owner: OWNER_EMAIL, loginUrl: backend.origin, savedAt: Date.now(),
    }));
    writeFileSync(join(codemieHome, 'work-consent.json'), JSON.stringify({
      version: 1,
      entries: [{
        owner_hash: ownerHash(OWNER_EMAIL), api_identity: apiIdentity(environmentUrl), project: '*', folder: '*',
        id: 'a1b2c3d4e5f60718', connected_at: Date.now(), all_folders: true,
      }],
    }));
  }

  /** Starts the stand-in and registers it as the running daemon with the CLI's own version. */
  async function registerRunningDaemon(consentProtocol: number | undefined): Promise<number> {
    const portFile = join(root, 'stand-in-port');
    rmSync(portFile, { force: true });
    rmSync(seenPath(), { force: true });
    standIn = spawn(process.execPath, ['-e', STAND_IN_SOURCE, portFile, answersPath(), seenPath()], { stdio: 'ignore' });
    expect(await until(() => existsSync(portFile) && readFileSync(portFile, 'utf-8') !== '', 10_000), 'stand-in daemon did not start').toBe(true);
    const port = Number(readFileSync(portFile, 'utf-8'));
    writeFileSync(statePath(), JSON.stringify({
      pid: standIn.pid,
      port,
      url: `http://127.0.0.1:${port}`,
      profile: PROFILE,
      gatewayKey: GATEWAY_KEY,
      targetUrl: `${backend.origin}/code-assistant-api`,
      provider: 'ai-run-sso',
      project: PROJECT,
      version: CLI_VERSION,
      ...(consentProtocol === undefined ? {} : { consentProtocol }),
      startedAt: new Date().toISOString(),
    }, null, 2));
    return standIn.pid as number;
  }

  /** The real CLI, in a child process (async: the backend lives in this process). */
  function runRevoke(): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(CODEMIE_|CLAUDE_|ANTHROPIC_|OTEL_)/i.test(key)) env[key] = value;
    }
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [BIN, 'proxy', 'analytics', 'consent', 'revoke'], {
        cwd: workDir,
        env: { ...env, NO_COLOR: '1', FORCE_COLOR: '0', CODEMIE_HOME: codemieHome, HOME: userHome, USERPROFILE: userHome },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`consent revoke did not finish in ${REVOKE_TIMEOUT_MS} ms\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, REVOKE_TIMEOUT_MS);
      child.on('error', (error) => { clearTimeout(timer); fail(error); });
      child.on('close', (status) => { clearTimeout(timer); done({ status, stdout, stderr }); });
    });
  }

  beforeEach(async () => {
    for (const file of ['proxy-daemon.json', 'project-consent.json', 'work-consent.json', 'background-destination.json', 'proxy-connection.json']) {
      rmSync(join(codemieHome, file), { force: true });
    }
    await seedDestinationAndLegacyConsent();
  });

  afterEach(async () => {
    // Only what this test started: the stand-in, and the daemon the CLI started in its place (named by the state file
    // inside this test's own home).
    const pids = new Set<number>();
    if (standIn?.pid) pids.add(standIn.pid);
    try {
      const state = readState();
      if (typeof state.pid === 'number') pids.add(state.pid);
    } catch { /* no state file */ }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    await until(() => [...pids].every((pid) => !alive(pid)), 3_000);
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    standIn = undefined;
  });

  // @case consent-revoke-pre-upgrade-daemon_TC_001
  it('replaces the running same-version daemon before the withdrawal is stored and confirmed', async () => {
    const oldPid = await registerRunningDaemon(undefined);
    const before = readState();
    expect(before.version).toBe(CLI_VERSION);
    expect(before.consentProtocol).toBeUndefined();
    expect(alive(oldPid) && storedAnswer() === undefined, 'a live daemon with no project answer stored yet').toBe(true); // repro:precondition

    const result = await runRevoke();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`Consent withdrawn for project ${PROJECT}`);
    expect(storedAnswer()).toBe('no');

    // The CLI confirmed: the daemon that ignores the project answer must be gone and the current one must run.
    const after = readState();
    expect({
      oldDaemonStillRunning: alive(oldPid),
      samePidKept: after.pid === oldPid,
      replacementEnforcesConsent: typeof after.consentProtocol === 'number' && after.consentProtocol >= 1,
    }).toEqual({ oldDaemonStillRunning: false, samePidKept: false, replacementEnforcesConsent: true }); // repro:symptom

    expect(alive(after.pid as number)).toBe(true);
    // Killed before the "no" was stored: it never saw the answers file while it ran.
    expect(existsSync(seenPath())).toBe(false);
  }, 60_000);

  // @case consent-revoke-pre-upgrade-daemon_TC_002
  it('control: leaves a same-version daemon that already enforces the project answer running', async () => {
    const pid = await registerRunningDaemon(1);

    const result = await runRevoke();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`Consent withdrawn for project ${PROJECT}`);
    expect(storedAnswer()).toBe('no');

    expect(alive(pid)).toBe(true);
    expect(readState().pid).toBe(pid);
    // The harness does see the answer on a daemon that is left running, so the order assertion above can fail.
    expect(await until(() => existsSync(seenPath()), 3_000)).toBe(true);
  }, 60_000);
});
