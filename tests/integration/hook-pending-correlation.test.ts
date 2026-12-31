/**
 * Claude pending-correlation recovery during a session — CLI process-level contract (EPMCDME-18877)
 *
 * The developer's tests for the fix call the hook handlers and the record helper in-process with mocks
 * (a mocked lock, a mocked session store, a mocked transcript reader). These drive the built
 * `bin/codemie.js hook` as separate processes in an isolated CODEMIE_HOME, with a real transcript file
 * appearing on disk and a real lock file, then read the session record, the local metrics file and the
 * upload detector back. No real Claude, network or credentials are involved.
 *
 * Outcomes are asserted from record state, logs and detector output, never from elapsed time.
 * Not covered on purpose: the SessionSyncer gate (developer unit tests cover it with real record shapes;
 * a process-level run would wait on the unreachable endpoint's retries), the start delay, and the
 * questions still open with the developer (zero-prompt warning, SessionEnd without a path, stale reconcile).
 * Also left to the developer's in-process tests: the helper's guards for a record that is no longer `pending`, one that
 * already names a file, and one of another generation.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = join(REPO_ROOT, 'bin', 'codemie.js');
const DIST = join(REPO_ROOT, 'dist');
const RUN_TIMEOUT_MS = 30_000;
const STILL_ABSENT = 'Claude transcript is still absent';
/** A valid 1x1 PNG, so the detector has real base64 content to extract. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

interface SessionRecord {
  status: string;
  correlation?: { status?: string; agentSessionFile?: string };
}

describe('hook process: pending Claude record is matched during the session', () => {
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

  function scenario(label: string): Scenario {
    const home = mkdtempSync(join(tmpdir(), `codemie-hook-pend-${label}-`));
    homes.push(home);
    const dir = join(home, 'claude-projects', 'proj');
    mkdirSync(dir, { recursive: true });
    return { home, codemieId: `codemie-${label}`, nativeId: `native-${label}`, transcript: join(dir, 'native.jsonl') };
  }

  /** One prompt with an attached image and one answer with usage, stamped inside the session. */
  function writeTranscript(path: string): void {
    const stamp = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
    const user = {
      type: 'user', uuid: 'u-1', parentUuid: null, promptId: 'p-1', isSidechain: false, sessionId: 'native', cwd: tmpdir(),
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this [Image: source: /synthetic/pic.png]' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
        ],
      },
      timestamp: stamp(1_000),
    };
    const assistant = {
      type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', promptId: 'p-1', isSidechain: false, sessionId: 'native', cwd: tmpdir(),
      message: {
        id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
      timestamp: stamp(2_000),
    };
    writeFileSync(path, `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`, 'utf-8');
  }

  function cliEnv(s: Scenario): NodeJS.ProcessEnv {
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
    env.CODEMIE_AGENT = 'claude';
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

  function run(s: Scenario, args: string[], stdin?: string): Promise<{ code: number | null; out: string }> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, args, { cwd: s.home, env: cliEnv(s), windowsHide: true });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`process did not exit within ${RUN_TIMEOUT_MS}ms: ${args.join(' ').slice(0, 80)}`));
      }, RUN_TIMEOUT_MS);
      child.stdout.on('data', d => (out += String(d)));
      child.stderr.resume();
      child.on('error', fail);
      child.on('close', code => {
        clearTimeout(timer);
        done({ code, out });
      });
      child.stdin.end(stdin ?? '');
    });
  }

  function hook(s: Scenario, event: Record<string, unknown>): Promise<{ code: number | null; out: string }> {
    const payload = JSON.stringify({
      session_id: s.nativeId, transcript_path: s.transcript, cwd: s.home, permission_mode: 'default', ...event,
    });
    return run(s, [BIN, 'hook'], payload);
  }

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

  /** The names of the files the assistants-chat upload detector finds for the live session. */
  async function detectedFiles(s: Scenario): Promise<string[]> {
    const module = pathToFileURL(join(DIST, 'cli', 'commands', 'assistants', 'chat', 'claudeUploadsDetector.js')).href;
    const script =
      `const m = await import(${JSON.stringify(module)});` +
      `const files = await m.detectFileUploadsFromSession(${JSON.stringify(s.codemieId)});` +
      'console.log("DETECTED " + JSON.stringify(files.map(f => f.fileName)));';
    const { out } = await run(s, ['--input-type=module', '-e', script]);
    const line = out.split('\n').find(l => l.startsWith('DETECTED '));
    if (!line) throw new Error(`The detector printed no result: ${out.slice(-300)}`);
    return JSON.parse(line.slice('DETECTED '.length)) as string[];
  }

  const start = { hook_event_name: 'SessionStart', source: 'startup' };
  const prompt = { hook_event_name: 'UserPromptSubmit' };
  const stop = { hook_event_name: 'Stop' };
  const end = { hook_event_name: 'SessionEnd', reason: 'other' };

  it('matches a pending session at the first Stop that finds the transcript, before SessionEnd, and SessionEnd keeps it', async () => {
    const s = scenario('stop');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');

    writeTranscript(s.transcript);
    await hook(s, stop);

    const midSession = record(s);
    expect(midSession.status).toBe('active');
    expect(midSession.correlation?.status).toBe('matched');
    expect(midSession.correlation?.agentSessionFile).toBe(s.transcript);
    expect(metricsLines(s)).toBeGreaterThan(0);
    const afterStop = metricsLines(s);

    await hook(s, end);

    const closed = record(s);
    expect(closed.status).toBe('completed');
    expect(closed.correlation?.status).toBe('matched');
    expect(closed.correlation?.agentSessionFile).toBe(s.transcript);
    expect(metricsLines(s)).toBe(afterStop);
  });

  it('matches a pending session at a prompt when the transcript already exists', async () => {
    const s = scenario('prompt');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');

    writeTranscript(s.transcript);
    await hook(s, prompt);

    expect(record(s).correlation?.status).toBe('matched');
    expect(record(s).correlation?.agentSessionFile).toBe(s.transcript);
  });

  it('leaves a pending session untouched by Stop and a prompt while the transcript is still absent, without a warning', async () => {
    const s = scenario('absent');
    await hook(s, start);
    await hook(s, prompt);
    await hook(s, stop);

    const rec = record(s);
    expect(rec.status).toBe('active');
    expect(rec.correlation?.status).toBe('pending');
    expect(rec.correlation?.agentSessionFile).toBeUndefined();
    const log = logText(s.home);
    expect(log.length).toBeGreaterThan(0); // the hooks ran and logged, so the absence of the warning means something
    expect(log).not.toContain(STILL_ABSENT);
  });

  it('the upload detector skips the session while pending and finds the attachment once Stop has matched it', async () => {
    const s = scenario('detector');
    await hook(s, start);
    expect(await detectedFiles(s)).toEqual([]);

    writeTranscript(s.transcript);
    await hook(s, prompt);
    await hook(s, stop);

    expect(record(s).status).toBe('active');
    expect(await detectedFiles(s)).toEqual(['pic.png']);
  });

  it('does not wait on a held reconcile lock: Stop exits while it is held and leaves the record pending, and the next Stop matches it', async () => {
    const s = scenario('lock');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');
    writeTranscript(s.transcript);

    // The test process holds the record's reconcile lock, as a running reconcile would.
    const lockModule = await import(pathToFileURL(join(DIST, 'utils', 'pid-lock.js')).href);
    const lock = await lockModule.acquirePidLock(join(s.home, 'sessions', `${s.codemieId}.reconcile.lock`), { mode: 'try' });
    expect(lock).not.toBeNull();
    let hookRun: Promise<{ code: number | null }> | undefined;
    try {
      hookRun = hook(s, stop);
      // A hook that waits for the lock holds on for its whole wait budget (10 s), far beyond a normal hook run.
      // The margin is deliberately wide: this decides "exited while the lock was still held" against "waiting".
      const outcome = await Promise.race([hookRun.then(() => 'exited'), new Promise(done => setTimeout(() => done('waiting'), 6_000))]);
      expect(outcome).toBe('exited');
      expect(record(s).correlation?.status).toBe('pending');
      expect(record(s).correlation?.agentSessionFile).toBeUndefined();
    } finally {
      await lock.release();
      await hookRun?.catch(() => undefined);
    }

    await hook(s, stop);
    expect(record(s).correlation?.status).toBe('matched');
    expect(record(s).correlation?.agentSessionFile).toBe(s.transcript);
  });

  it('matches a pending session at SubagentStop when the transcript exists', async () => {
    const s = scenario('subagent');
    await hook(s, start);
    expect(record(s).correlation?.status).toBe('pending');

    writeTranscript(s.transcript);
    await hook(s, {
      hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'agent-1', agent_transcript_path: join(s.home, 'subagent.jsonl'),
    });

    expect(record(s).status).toBe('active');
    expect(record(s).correlation?.status).toBe('matched');
    expect(record(s).correlation?.agentSessionFile).toBe(s.transcript);
  });
});
