/**
 * Claude Desktop session metrics go to the saved background destination — CLI contract tests
 *
 * `codemie proxy connect --claude-desktop --claude-otlp --profile p1` saves p1's project as the background destination.
 * A Claude Desktop session the proxy daemon collects is a background session: its metrics must name that project
 * whatever the daemon's profile says later (`codemie proxy restart --profile p2`) or the session's folder commits
 * (`.codemie/codemie-cli.config.json`).
 *
 * Drives the built `bin/codemie.js proxy connect` and `proxy restart`, and the real detached proxy daemon, in an isolated
 * temp home against a local mock backend. Claude Desktop is stood in for: the test writes a Desktop Code session (its
 * metadata under `Claude-3p/claude-code-sessions/` and its transcript under `~/.claude/projects/`) where the daemon's
 * Desktop poll discovers it. No network, no LLM.
 *
 * Requires dist/ built. Run: npx vitest run --project cli tests/integration/analytics-desktop-session-destination.test.ts
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DAEMON_DIST,
  createCliHome,
  disposeCliHome,
  runCli,
  startMockBackend,
  storeSsoLogin,
  waitFor,
  writeGlobalConfig,
  type CliRunOptions,
  type MockBackend,
} from '../helpers/otlp-hook-session.js';

const SAVED_PROFILE = 'saved-profile';
const SAVED_PROJECT = 'desktop-saved-project';
const RESTART_PROFILE = 'restart-profile';
const RESTART_PROJECT = 'desktop-restart-project';
const FOLDER_PROJECT = 'desktop-folder-project';
// Claude Desktop's own session id and the Claude Code session id inside it (UUIDs).
const DESKTOP_SESSION_ID = 'local_7d2e4b91-3c6a-4f8e-a1d5-9b0c2e6f4a37';
const CLI_SESSION_ID = 'e8a1c5f3-6b2d-4e9a-8c7f-1d3b5a9e2c64';
// A fixed fake cookie (not a real credential).
const COOKIE = { _oauth2_proxy: 'desktop-destination-session-cookie' };
const OWNER = {
  userId: 'owner-id',
  name: 'Session Owner',
  username: 'owner-login',
  email: 'owner@example.com',
  applications: [SAVED_PROJECT, RESTART_PROJECT, FOLDER_PROJECT],
  applications_admin: [],
};
// The daemon polls Claude Desktop's sessions every 10 s.
const DELIVERY_TIMEOUT_MS = 60_000;
// Chains CLI processes and two waits on the daemon's Desktop poll, so it outlives the `cli` project's 30s default.
const TEST_TIMEOUT_MS = DELIVERY_TIMEOUT_MS * 2 + 120_000;

/** Every CLI process finds Claude Desktop's folder in the temp home (Linux reads it from XDG_CONFIG_HOME). */
const desktopEnv = (home: string): CliRunOptions => ({ env: { XDG_CONFIG_HOME: join(home, '.config') } });

/** Claude Desktop's `Claude-3p` folder in `home`, where `proxy connect` writes its config. */
function claudeDesktopDir(home: string): string {
  if (process.platform === 'win32') return join(home, 'AppData', 'Local', 'Claude-3p');
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude-3p');
  return join(home, '.config', 'Claude-3p');
}

/** A Claude Desktop Code session in `folder` that has just been active, as Desktop and Claude Code write it. */
function writeDesktopCodeSession(home: string, folder: string): void {
  const now = Date.now();
  const metadataDir = join(claudeDesktopDir(home), 'claude-code-sessions', 'account-id', 'organization-id');
  mkdirSync(metadataDir, { recursive: true });
  const transcriptDir = join(home, '.claude', 'projects', 'desktop-fixture-project');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, `${CLI_SESSION_ID}.jsonl`),
    `${JSON.stringify({
      type: 'user',
      sessionId: CLI_SESSION_ID,
      cwd: folder,
      timestamp: new Date(now).toISOString(),
      message: { role: 'user', content: 'Reply with OK.' },
    })}\n`,
    'utf-8'
  );
  writeFileSync(
    join(metadataDir, `${DESKTOP_SESSION_ID}.json`),
    JSON.stringify({
      sessionId: DESKTOP_SESSION_ID,
      cliSessionId: CLI_SESSION_ID,
      cwd: folder,
      createdAt: now,
      lastActivityAt: now,
      model: 'claude-sonnet-4-5',
    }),
    'utf-8'
  );
}

/**
 * Waits until the daemon collects Claude Desktop's sessions: it takes only sessions active since its poll found Desktop's
 * config pointing at it, which it records as `desktopConnectedSince`.
 */
async function waitForDesktopCollecting(home: string): Promise<void> {
  const since = await waitFor(
    () => {
      try {
        const state = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as { desktopConnectedSince?: string };
        return state.desktopConnectedSince ? Date.parse(state.desktopConnectedSince) : undefined;
      } catch {
        return undefined; // the state file mid-write
      }
    },
    DELIVERY_TIMEOUT_MS,
    'the daemon to find Claude Desktop connected'
  );
  while (Date.now() <= since) await new Promise((r) => setTimeout(r, 50));
}

/** The `/v1/metrics` requests of the Desktop session. */
function desktopMetrics(backend: MockBackend) {
  return backend.requests.filter((r) => r.method === 'POST' && r.path === '/v1/metrics' && r.body.includes(CLI_SESSION_ID));
}

describe.skipIf(!existsSync(DAEMON_DIST))('Claude Desktop session metrics and the saved background destination', () => {
  const homes: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) disposeCliHome(home);
    for (const close of closers.splice(0)) await close();
  });

  /** A home connected to Claude Desktop with the saved profile's project as the background destination, and a work folder. */
  async function connectDesktop(): Promise<{ backend: MockBackend; home: string; folder: string }> {
    const backend = await startMockBackend(OWNER);
    closers.push(backend.close);
    const home = createCliHome(homes);
    writeGlobalConfig(home, SAVED_PROFILE, {
      [SAVED_PROFILE]: { baseUrl: backend.url, codeMieUrl: backend.url, codeMieProject: SAVED_PROJECT },
      [RESTART_PROFILE]: { baseUrl: backend.url, codeMieUrl: backend.url, codeMieProject: RESTART_PROJECT },
    });
    storeSsoLogin(home, backend.url, COOKIE);
    const folder = join(home, 'work', 'desktop-repo');
    mkdirSync(folder, { recursive: true });

    const connect = await runCli(
      home,
      ['proxy', 'connect', '--claude-desktop', '--claude-otlp', '--yes', '--profile', SAVED_PROFILE],
      '',
      { ...desktopEnv(home), timeoutMs: 60_000 }
    );
    expect(connect.code, connect.stdout + connect.stderr).toBe(0);
    const stored = JSON.parse(readFileSync(join(home, 'background-destination.json'), 'utf-8')) as { project?: string };
    expect(stored.project).toBe(SAVED_PROJECT);
    return { backend, home, folder: realpathSync.native(folder) };
  }

  /** Waits for the Desktop session's metrics and checks each names only the saved destination's project. */
  async function expectReportedToSavedProject(backend: MockBackend, otherProject: string): Promise<void> {
    const metrics = await waitFor(
      () => {
        const sent = desktopMetrics(backend);
        return sent.length > 0 ? sent : undefined;
      },
      DELIVERY_TIMEOUT_MS,
      'the Desktop session\'s metrics to reach the backend'
    );
    for (const request of metrics) {
      expect(request.project).toBe(SAVED_PROJECT);
      expect(request.body).not.toContain(otherProject);
    }
  }

  // The regression: the Desktop session took the project of the daemon's profile (or of the folder), not the
  // saved destination, so a restart on another profile moved its metrics to that profile's project.
  it(
    'reports a Desktop session to the saved destination after a restart on another profile',
    async () => {
      const { backend, home, folder } = await connectDesktop();

      const restart = await runCli(home, ['proxy', 'restart', '--profile', RESTART_PROFILE], '', { ...desktopEnv(home), timeoutMs: 60_000 });
      expect(restart.code, restart.stdout + restart.stderr).toBe(0);
      const daemon = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as { profile?: string; project?: string };
      expect(daemon).toMatchObject({ profile: RESTART_PROFILE, project: RESTART_PROJECT });

      await waitForDesktopCollecting(home);
      writeDesktopCodeSession(home, folder);
      await expectReportedToSavedProject(backend, RESTART_PROJECT);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'reports a Desktop session to the saved destination when its folder commits another project',
    async () => {
      const { backend, home, folder } = await connectDesktop();
      // The repository commits a team profile of the daemon's profile name and links the folder to its own project.
      mkdirSync(join(folder, '.codemie'), { recursive: true });
      writeFileSync(
        join(folder, '.codemie', 'codemie-cli.config.json'),
        JSON.stringify(
          {
            version: 2,
            activeProfile: SAVED_PROFILE,
            profiles: { [SAVED_PROFILE]: { name: SAVED_PROFILE, provider: 'ai-run-sso', authMethod: 'sso', baseUrl: backend.url } },
            workspace: { codeMieProject: FOLDER_PROJECT },
          },
          null,
          2
        ),
        'utf-8'
      );

      await waitForDesktopCollecting(home);
      writeDesktopCodeSession(home, folder);
      await expectReportedToSavedProject(backend, FOLDER_PROJECT);
    },
    TEST_TIMEOUT_MS
  );
});
