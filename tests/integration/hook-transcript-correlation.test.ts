/**
 * Claude transcript correlation — CLI process-level contract (EPMCDME-16974)
 *
 * The developer's unit and hook tests mock `waitForTranscript`; these drive the built `bin/codemie.js hook`
 * as separate processes in an isolated CODEMIE_HOME, with a real file appearing on disk, and read the
 * session record and the local metrics file back. No real Claude, network or credentials are involved.
 *
 * Outcomes are asserted from record state and the file log, never from elapsed time, so a slow machine
 * cannot fail a case. A transcript that must arrive during the wait is written when the hook process has
 * shown its first log line, and the wait budget is 2 s, so the outcome holds whether or not the wait
 * has already started.
 *
 * Not covered here on purpose: mid-session sync and upload detection while pending (EPMCDME-18877),
 * the start delay, the zero-prompt warning and SessionEnd without a transcript path (open questions).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = join(REPO_ROOT, 'bin', 'codemie.js');
const RUN_TIMEOUT_MS = 30_000;
const NOT_WRITTEN_YET = 'is not written yet; correlation stays pending until SessionEnd';
const STILL_ABSENT = 'Claude transcript is still absent';

interface SessionRecord {
  status: string;
  correlation?: { status?: string; agentSessionFile?: string; agentSessionId?: string };
}

describe('hook process: claude transcript correlation', () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* ignore cleanup errors */
      }
    }
  });

  interface Scenario {
    home: string;
    codemieId: string;
    nativeId: string;
    transcript: string;
  }

  function scenario(label: string, file = 'native.jsonl'): Scenario {
    const home = mkdtempSync(join(tmpdir(), `codemie-hook-corr-${label}-`));
    homes.push(home);
    const dir = join(home, 'claude-projects', 'proj');
    mkdirSync(dir, { recursive: true });
    return { home, codemieId: `codemie-${label}`, nativeId: `native-${label}`, transcript: join(dir, file) };
  }

  /** A minimal Claude transcript: one prompt and one answer with usage, stamped inside the session. */
  function writeTranscript(path: string): void {
    const stamp = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
    const user = {
      type: 'user', uuid: 'u-1', parentUuid: null, isSidechain: false, sessionId: 'native', cwd: tmpdir(),
      message: { role: 'user', content: 'say ok' }, timestamp: stamp(1_000),
    };
    const assistant = {
      type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', isSidechain: false, sessionId: 'native', cwd: tmpdir(),
      message: {
        id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
      timestamp: stamp(2_000),
    };
    writeFileSync(path, `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`, 'utf-8');
  }

  function cliEnv(s: Scenario, agent: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NO_COLOR;
    for (const key of Object.keys(env)) {
      if (key.startsWith('CODEMIE_') || key.startsWith('VITEST') || key.toLowerCase().startsWith('npm_config_')) delete env[key];
    }
    delete env.NODE_ENV;
    env.HOME = s.home;
    env.USERPROFILE = s.home;
    env.APPDATA = join(s.home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(s.home, 'AppData', 'Local');
    env.DO_NOT_TRACK = '1';
    env.npm_config_update_notifier = 'false';
    env.CODEMIE_HOME = s.home;
    env.CODEMIE_AGENT = agent;
    env.CODEMIE_SESSION_ID = s.codemieId;
    env.CODEMIE_PROVIDER = 'litellm';
    env.CODEMIE_BASE_URL = 'http://127.0.0.1:9';
    env.CODEMIE_API_KEY = 'qa-fake-key';
    return env;
  }

  function logText(home: string): string {
    const dir = join(home, 'logs');
    if (!existsSync(dir)) return '';
    return readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf-8')).join('\n');
  }

  /**
   * Runs one hook process. `onStarted` fires once, when the process has written its first log line,
   * so a file it creates appears while the process is running rather than before it was spawned.
   */
  function hook(
    s: Scenario,
    event: Record<string, unknown>,
    agent = 'claude',
    onStarted?: () => void
  ): Promise<{ code: number | null }> {
    const payload = JSON.stringify({
      session_id: s.nativeId, transcript_path: s.transcript, cwd: s.home, permission_mode: 'default', ...event,
    });
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [BIN, 'hook'], { cwd: s.home, env: cliEnv(s, agent), windowsHide: true });
      // The session id is logged at process start. The file is created right after that line is seen, which is shortly before or
      // inside the 2 s wait; the test does not prove which. It checks that a file appearing around SessionStart is matched.
      let started = !onStarted;
      const poll = setInterval(() => {
        if (!started && logText(s.home).includes(s.codemieId)) {
          started = true;
          onStarted?.();
        }
      }, 20);
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`codemie hook ${String(event.hook_event_name)} did not exit within ${RUN_TIMEOUT_MS}ms`));
      }, RUN_TIMEOUT_MS);
      child.stdout.resume();
      child.stderr.resume();
      child.on('error', fail);
      child.on('close', code => {
        clearInterval(poll);
        clearTimeout(timer);
        done({ code });
      });
      child.stdin.end(payload);
    });
  }

  /** The live record, or the archived `completed_<id>.json` once SessionEnd has closed it. */
  function record(s: Scenario): SessionRecord {
    const dir = join(s.home, 'sessions');
    for (const name of [`${s.codemieId}.json`, `completed_${s.codemieId}.json`]) {
      const path = join(dir, name);
      if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf-8')) as SessionRecord;
    }
    throw new Error(`No session record for ${s.codemieId} in ${dir}: ${existsSync(dir) ? readdirSync(dir).join(', ') : 'no sessions dir'}`);
  }

  function metricsLines(s: Scenario): number {
    const dir = join(s.home, 'sessions');
    if (!existsSync(dir)) return 0;
    return readdirSync(dir)
      .filter(name => name.includes(s.codemieId) && name.endsWith('_metrics.jsonl'))
      .reduce((n, name) => n + readFileSync(join(dir, name), 'utf-8').split('\n').filter(Boolean).length, 0);
  }

  const start = { hook_event_name: 'SessionStart', source: 'startup' };
  const stop = { hook_event_name: 'Stop' };
  const end = { hook_event_name: 'SessionEnd', reason: 'other' };

  it('matches a session whose transcript already exists at SessionStart', async () => {
    const s = scenario('present');
    writeTranscript(s.transcript);

    await hook(s, start);

    const rec = record(s);
    expect(rec.correlation?.status).toBe('matched');
    expect(rec.correlation?.agentSessionFile).toBe(s.transcript);
    expect(logText(s.home)).not.toContain(NOT_WRITTEN_YET);
  });

  it('matches a session whose transcript is written while SessionStart is running', async () => {
    const s = scenario('during');

    await hook(s, start, 'claude', () => writeTranscript(s.transcript));

    const rec = record(s);
    expect(rec.correlation?.status).toBe('matched');
    expect(rec.correlation?.agentSessionFile).toBe(s.transcript);
    expect(logText(s.home)).not.toContain(NOT_WRITTEN_YET);
  });

  it('leaves a session pending, with no transcript named, when the transcript is never written', async () => {
    const s = scenario('never');

    await hook(s, start);

    const rec = record(s);
    expect(rec.status).toBe('active');
    expect(rec.correlation?.status).toBe('pending');
    expect(rec.correlation?.agentSessionFile).toBeUndefined();
    expect(logText(s.home)).toContain(NOT_WRITTEN_YET);
    expect(existsSync(s.transcript)).toBe(false);
  });

  it('recovers a transcript that arrives after the wait at SessionEnd, without a Stop', async () => {
    const s = scenario('late-end');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');

    writeTranscript(s.transcript);
    await hook(s, end);

    const rec = record(s);
    expect(rec.status).toBe('completed');
    expect(rec.correlation?.status).toBe('matched');
    expect(rec.correlation?.agentSessionFile).toBe(s.transcript);
    expect(logText(s.home)).not.toContain(STILL_ABSENT);
  });

  it('keeps a session pending at SessionEnd when the transcript never appears, and logs that it is still absent', async () => {
    const s = scenario('absent-end');
    await hook(s, start);

    await hook(s, end);

    const rec = record(s);
    expect(rec.correlation?.status).toBe('pending');
    expect(rec.correlation?.agentSessionFile).toBeUndefined();
    expect(metricsLines(s)).toBe(0);
    expect(logText(s.home)).toContain(STILL_ABSENT);
  });

  it('processes a late transcript across Stop and SessionEnd into local metrics and a matched record', async () => {
    const s = scenario('lifecycle');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');

    writeTranscript(s.transcript);
    await hook(s, stop);
    expect(metricsLines(s)).toBeGreaterThan(0);
    const afterStop = metricsLines(s);

    await hook(s, end);

    const rec = record(s);
    expect(rec.status).toBe('completed');
    expect(rec.correlation?.status).toBe('matched');
    expect(rec.correlation?.agentSessionFile).toBe(s.transcript);
    expect(metricsLines(s)).toBe(afterStop);
  });

  describe('sessions the wait does not apply to', () => {
    it.each([
      ['claude-acp', 'native.jsonl'],
      ['codex', 'native.jsonl'],
    ])('%s with an absent transcript is neither waited for nor left pending', async (agent, file) => {
      // `matched` with the file still absent is the evidence that no wait happened; the log check is supporting only.
      const s = scenario(`other-${agent}`, file);

      await hook(s, start, agent);

      expect(record(s).correlation?.status).toBe('matched');
      expect(logText(s.home)).not.toContain(NOT_WRITTEN_YET);
    });

    it('a shared .db transcript store is neither waited for nor named as the session file', async () => {
      const s = scenario('shared-db', 'native.db');

      await hook(s, start);

      const rec = record(s);
      expect(rec.correlation?.status).toBe('matched');
      expect(rec.correlation?.agentSessionFile).toBeUndefined();
      expect(logText(s.home)).not.toContain(NOT_WRITTEN_YET);
    });
  });
});
