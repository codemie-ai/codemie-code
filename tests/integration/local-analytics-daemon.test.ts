/**
 * The local analytics mode against its real proxy daemon: the process boundary the unit tests mock.
 *
 * Drives the built `bin/codemie.js` in private CODEMIE_HOME / user-home directories, so the real detached
 * `bin/proxy-daemon.js --mode local` starts, takes hook events and answers requests. Every daemon listens on a port
 * the OS handed out (never the shared default 4001) and is killed by the test that started it. The developer's real
 * ~/.codemie and ~/.claude, the OS scheduler and the shared proxy are never touched.
 *
 * Requires dist/ built. Run: npx vitest run --project cli tests/integration/local-analytics-daemon.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expectExit, realDir, runIsolatedCli, type IsolatedHomes } from '../helpers/isolated-cli.js';
import {
  assertLocalModeBuild,
  createClaudeShim,
  freshHomes,
  getFreePort,
  isPidAlive,
  killDaemon,
  localModeSettings,
  readDaemonState,
  waitFor,
  writeClaudeOtlpSettings,
  writeSyncSettings,
} from '../helpers/local-analytics.js';

// Each test chains several CLI processes and daemon starts, so it can outlive the `cli` project's 30s default.
const TEST_TIMEOUT_MS = 120_000;
const CLI_TIMEOUT_MS = 40_000;

let sandbox: string;
let claudeShimDir: string;
const started: IsolatedHomes[] = [];

function run(homes: IsolatedHomes, args: string[], input?: string) {
  return runIsolatedCli(homes, args, { cwd: sandbox, input, pathPrefix: claudeShimDir, timeoutMs: CLI_TIMEOUT_MS });
}

/** Homes of a machine in the local mode: sync settings with `local: true`, no CLI profile, no proxy running. */
function localMachine(name: string, settings: Record<string, unknown> = {}): IsolatedHomes {
  const homes = freshHomes(sandbox, name);
  writeSyncSettings(homes.codemieHome, localModeSettings(settings));
  started.push(homes);
  return homes;
}

function sessionStartInput(sessionId: string, cwd: string): string {
  return JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: sessionId,
    transcript_path: join(cwd, 'transcript.jsonl'),
    cwd,
  });
}

function spoolFile(homes: IsolatedHomes, sessionId: string): string {
  return join(homes.codemieHome, 'analytics', 'spool', `${sessionId}.hooks.ndjson`);
}

/** The hook events of one spool file: each line is the envelope the daemon wrote, its `hookEvent` a JSON string. */
function spooledEvents(homes: IsolatedHomes, sessionId: string): Array<Record<string, unknown>> {
  return readFileSync(spoolFile(homes, sessionId), 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse((JSON.parse(line) as { hookEvent: string }).hookEvent) as Record<string, unknown>);
}

describe('local analytics mode — the real local proxy daemon', () => {
  beforeAll(() => {
    assertLocalModeBuild();
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-daemon-')));
    claudeShimDir = createClaudeShim(join(sandbox, 'claude-shim'));
  });

  afterAll(() => {
    for (const homes of started) killDaemon(homes.codemieHome);
    // Retries cover file handles a killed daemon releases a moment later on Windows.
    if (sandbox) rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  // @case local-analytics-mode_TC_001
  it('a hook event with no proxy running starts the local proxy, is spooled with no login, and the proxy has no upstream', async () => {
    const port = await getFreePort();
    const homes = localMachine('tc001', { includeExternal: 'always' });
    // The daemon starts on the port Claude Code's OTLP endpoint names: this is how the test picks a free one.
    writeClaudeOtlpSettings(homes.userHome, port);
    const project = realDir(join(sandbox, 'tc001', 'project'));
    const firstSession = randomUUID();
    expect(readDaemonState(homes.codemieHome), 'no proxy before the first event').toBeNull();

    const first = run(homes, ['hook', '--agent', 'claude-code-otlp'], sessionStartInput(firstSession, project));

    expectExit(first, 0);
    expect(first.stdout + first.stderr).not.toMatch(/log ?in|sign[- ]?in/i);
    const state = readDaemonState(homes.codemieHome);
    expect(state, 'the hook started the local daemon').not.toBeNull();
    expect(state!.mode).toBe('local');
    expect(state!.port).toBe(port);
    expect(isPidAlive(state!.pid)).toBe(true);
    // A daemon with an upstream records its target; the local one has none.
    expect(state!.targetUrl).toBeUndefined();

    expect(await waitFor(() => existsSync(spoolFile(homes, firstSession))), 'the hook event reached the local spool').toBe(true);
    const events = spooledEvents(homes, firstSession);
    expect(events.map((event) => event.type)).toContain('agent.session.start');
    expect(events.every((event) => event.session_id === firstSession)).toBe(true);

    // A model route is answered with the 404 of the proxy that has no upstream, even with the right gateway key.
    const response = await fetch(`${state!.url}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state!.gatewayKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'any', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toBe('This proxy has no upstream');

    // Stop the daemon: the next event starts it again and is spooled.
    process.kill(state!.pid, 'SIGTERM');
    expect(await waitFor(() => !isPidAlive(state!.pid)), 'the daemon stopped').toBe(true);
    const secondSession = randomUUID();

    const second = run(homes, ['hook', '--agent', 'claude-code-otlp'], sessionStartInput(secondSession, project));

    expectExit(second, 0);
    const restarted = readDaemonState(homes.codemieHome);
    expect(restarted, 'the second event started the daemon again').not.toBeNull();
    expect(restarted!.mode).toBe('local');
    expect(restarted!.pid).not.toBe(state!.pid);
    expect(isPidAlive(restarted!.pid)).toBe(true);
    expect(await waitFor(() => existsSync(spoolFile(homes, secondSession))), 'the second event reached the local spool').toBe(true);
    expect(spooledEvents(homes, secondSession).map((event) => event.type)).toContain('agent.session.start');
  }, TEST_TIMEOUT_MS);

  // @case local-analytics-mode_TC_014
  it('proxy start keeps the local proxy, proxy restart restarts it on the same port, and proxy stop removes it', async () => {
    const port = await getFreePort();
    const homes = localMachine('tc014');

    const start = run(homes, ['proxy', 'start', '--port', String(port)]);

    expectExit(start, 0);
    const first = readDaemonState(homes.codemieHome);
    expect(first, 'proxy start recorded the daemon').not.toBeNull();
    expect(first!.mode).toBe('local');
    expect(first!.port).toBe(port);
    expect(first!.url).toContain(`:${port}`);
    expect(isPidAlive(first!.pid)).toBe(true);
    expect(start.stdout).toContain(`The local analytics proxy is running on ${first!.url}.`);

    const again = run(homes, ['proxy', 'start']);

    expectExit(again, 0);
    const kept = readDaemonState(homes.codemieHome);
    expect(kept!.pid, 'a second start keeps the same daemon').toBe(first!.pid);
    expect(kept!.port).toBe(port);
    expect(again.stdout).toContain(`The local analytics proxy is running on ${kept!.url}.`);

    const restart = run(homes, ['proxy', 'restart']);

    expectExit(restart, 0);
    const restarted = readDaemonState(homes.codemieHome);
    expect(restarted!.pid, 'restart starts a new daemon').not.toBe(first!.pid);
    expect(restarted!.port, 'restart keeps the port').toBe(port);
    expect(restarted!.mode).toBe('local');
    expect(isPidAlive(restarted!.pid)).toBe(true);
    expect(await waitFor(() => !isPidAlive(first!.pid)), 'the first daemon is gone').toBe(true);
    expect(restart.stdout).toContain(`The local analytics proxy is running on ${restarted!.url}.`);

    const stop = run(homes, ['proxy', 'stop']);

    expectExit(stop, 0);
    expect(stop.stdout).toContain('Proxy stopped');
    expect(await waitFor(() => !isPidAlive(restarted!.pid)), 'the daemon is gone').toBe(true);
    expect(readDaemonState(homes.codemieHome)).toBeNull();
  }, TEST_TIMEOUT_MS);
});
