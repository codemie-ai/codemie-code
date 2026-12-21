/**
 * Native telemetry stored under the session's reduction decision (`appendNativeTelemetry`) and the rewrite of the
 * unforwarded tail when a session turns on (`reduceUnforwardedNativeLocked`). Real code, a temp home (so a temp spool and a
 * temp analytics folder), real session lock; only the logger is replaced and `copyFile`/`rename` can be told to misbehave.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  /** Runs once right after the next `copyFile` (a producer appending while a rewrite is in progress). */
  afterCopy: undefined as undefined | (() => Promise<void>),
  failRename: false,
  /** `stat` of a path that ends with this rejects with EACCES. */
  unstatable: '',
  failOpen: false,
  /** Runs once right after the next `readFile` of a held file (another process at work during a settle). */
  afterHeldRead: undefined as undefined | (() => Promise<void>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: (async (...args: Parameters<typeof actual.copyFile>) => {
      await actual.copyFile(...args);
      const hook = state.afterCopy;
      state.afterCopy = undefined;
      if (hook) await hook();
    }) as typeof actual.copyFile,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      if (state.unstatable && String(args[0]).endsWith(state.unstatable)) {
        return Promise.reject(Object.assign(new Error('EACCES: simulated stat failure'), { code: 'EACCES' }));
      }
      return actual.stat(...args);
    }) as typeof actual.stat,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const data = await actual.readFile(...args);
      if (state.afterHeldRead && String(args[0]).endsWith('.held')) {
        const hook = state.afterHeldRead;
        state.afterHeldRead = undefined;
        await hook();
      }
      return data;
    }) as typeof actual.readFile,
    open: ((...args: Parameters<typeof actual.open>) => {
      if (state.failOpen) return Promise.reject(Object.assign(new Error('EMFILE: simulated open failure'), { code: 'EMFILE' }));
      return actual.open(...args);
    }) as typeof actual.open,
    rename: ((...args: Parameters<typeof actual.rename>) => {
      if (state.failRename) return Promise.reject(Object.assign(new Error('EIO: simulated rename failure'), { code: 'EIO' }));
      return actual.rename(...args);
    }) as typeof actual.rename,
  };
});

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/utils/logger.js', () => ({ logger: loggerMock }));

const SESSION = 'sess-1';
const SECRET = 'echo private';
const EMAIL = 'dev@example.com';

/** An OTLP/JSON export whose reduction removes the email and the command text. */
const nativeLine = (marker?: string): string =>
  JSON.stringify({
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
      // The session id is kept by the reduction, so it tells the lines apart afterwards.
      { key: 'session.id', value: { stringValue: marker ? `${SESSION}-${marker}` : SESSION } },
      { key: 'user.email', value: { stringValue: EMAIL } },
      { key: 'tool_parameters', value: { stringValue: JSON.stringify({ skill_name: 'review', bash_command: SECRET }) } },
    ] }] }] }],
  }) + '\n';

const stampedHook =
  JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'A', analytics_reduction: true }) }) + '\n';
const plainHook =
  JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'A' }) }) + '\n';

describe('native telemetry under the reduction decision', () => {
  let home: string;
  let spool: string;

  const at = (name: string): string => join(spool, `${SESSION}.${name}`);
  const modules = async () => {
    vi.resetModules();
    const nativeTelemetry = await import('../native-telemetry.js');
    const spoolIo = await import('../spool-io.js');
    const status = await import('../session-status.js');
    const paths = await import('../spool-paths.js');
    const sweep = await import('../sweep.js');
    return { ...nativeTelemetry, ...spoolIo, ...status, ...paths, ...sweep };
  };
  const names = async (): Promise<string[]> => (await readdir(spool)).filter((name) => name.startsWith(SESSION)).sort();

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'native-telemetry-'));
    spool = join(home, 'proxy', 'otlp-spool');
    vi.stubEnv('CODEMIE_HOME', home);
    state.afterCopy = undefined;
    state.failRename = false;
    state.unstatable = '';
    state.failOpen = false;
    state.afterHeldRead = undefined;
    loggerMock.warn.mockClear();
    loggerMock.debug.mockClear();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  describe('appendNativeTelemetry', () => {
    it('holds data of a session whose decision is unbound and writes no stream file', async () => {
      const { appendNativeTelemetry, readStatus } = await modules();

      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('held');

      expect(await readFile(at('otel_logs.ndjson.held'), 'utf-8')).toBe(nativeLine());
      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson`);
      expect((await readStatus(SESSION))?.unboundSince).toBeGreaterThan(0);
    });

    it('releases held JSON reduced and drops held protobuf when a hook binds the decision on', async () => {
      const { appendNativeTelemetry, appendSpool, readStatus } = await modules();
      await appendNativeTelemetry(SESSION, 'logsJson', nativeLine());
      await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-bytes'));

      await appendSpool(SESSION, 'hooks', stampedHook, ['A'], { reduced: true });

      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson.held`);
      expect(await names()).not.toContain(`${SESSION}.otel_logs.bin.held`);
      expect(await names()).not.toContain(`${SESSION}.otel_logs.bin`);
      const stored = await readFile(at('otel_logs.ndjson'), 'utf-8');
      expect(stored).not.toContain(EMAIL);
      expect(stored).not.toContain(SECRET);
      expect(stored).toContain('review');
      expect((await readStatus(SESSION))?.reduction).toBe(true);
    });

    it('decision on: JSON is stored reduced, protobuf is dropped', async () => {
      const { appendNativeTelemetry, appendSpool } = await modules();
      await appendSpool(SESSION, 'hooks', stampedHook, ['A'], { reduced: true });

      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('stored');
      expect(await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-bytes'))).toBe('dropped');

      const stored = await readFile(at('otel_logs.ndjson'), 'utf-8');
      expect(stored).not.toContain(SECRET);
      expect(stored.endsWith('\n')).toBe(true);
      expect(await names()).not.toContain(`${SESSION}.otel_logs.bin`);
    });

    it('decision on: a record that cannot be reduced is dropped', async () => {
      const { appendNativeTelemetry, appendSpool } = await modules();
      await appendSpool(SESSION, 'hooks', stampedHook, ['A'], { reduced: true });

      expect(await appendNativeTelemetry(SESSION, 'logsJson', 'not json at all\n')).toBe('dropped');
    });

    it('decision off: data is stored as it is', async () => {
      const { appendNativeTelemetry, appendSpool } = await modules();
      await appendSpool(SESSION, 'hooks', plainHook, ['A']);

      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('stored');
      expect(await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-bytes'))).toBe('stored');

      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toBe(nativeLine());
      expect((await readFile(at('otel_logs.bin'))).toString()).toBe('pb-bytes');
    });

    it('over the cap: answers over-cap, warns once per session and records the loss', async () => {
      const { appendNativeTelemetry, readStatus, MAX_HELD_NATIVE_BYTES } = await modules();
      await appendNativeTelemetry(SESSION, 'logsJson', nativeLine());
      await truncate(at('otel_logs.ndjson.held'), MAX_HELD_NATIVE_BYTES);
      const warnings = (): unknown[][] => loggerMock.warn.mock.calls.filter(([message]) => String(message).includes('holds too much'));

      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('b'))).toBe('over-cap');
      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('c'))).toBe('over-cap');

      expect(warnings()).toHaveLength(1);
      const loss = (await readStatus(SESSION))?.lastLoss;
      expect(loss).toMatchObject({ reason: 'native_hold_cap', stream: 'logsJson' });
      expect(loss?.bytes).toBe(Buffer.byteLength(nativeLine('b')) + Buffer.byteLength(nativeLine('c')));
      expect((await stat(at('otel_logs.ndjson.held'))).size).toBe(MAX_HELD_NATIVE_BYTES);
    });

    it('a status rewritten without reduction, with the marker beside it, still reads as on and stores as on', async () => {
      const { appendNativeTelemetry, appendSpool, readStatus } = await modules();
      await appendSpool(SESSION, 'hooks', stampedHook, ['A'], { reduced: true });
      expect(await names()).toContain(`${SESSION}.reduction`);
      // What CLI 0.17.7 does to the status: rewrites it without the fields it does not know.
      const raw = JSON.parse(await readFile(at('status'), 'utf-8')) as Record<string, unknown>;
      delete raw['reduction'];
      delete raw['projectScanned'];
      delete raw['reductionScanned'];
      await writeFile(at('status'), JSON.stringify(raw));

      expect((await readStatus(SESSION))?.reduction).toBe(true);
      expect(await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-bytes'))).toBe('dropped');
      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('stored');
      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    });

    it('a reduction marker that cannot be checked counts as on', async () => {
      const { appendNativeTelemetry, appendSpool } = await modules();
      await appendSpool(SESSION, 'hooks', plainHook, ['A']);
      state.unstatable = `${SESSION}.reduction`;

      await appendNativeTelemetry(SESSION, 'logsJson', nativeLine());

      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    });

    it('holds a new piece behind held files a settle could not release, so the stream keeps its order', async () => {
      const { appendNativeTelemetry, appendSpool } = await modules();
      await appendSpool(SESSION, 'hooks', plainHook, ['A']);
      // A held file that cannot be read (a directory): the settle fails and leaves it where it is.
      await mkdir(at('otel_metrics.ndjson.held'));

      expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('held');

      expect(await readFile(at('otel_logs.ndjson.held'), 'utf-8')).toBe(nativeLine());
      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson`);
    });
  });

  it('keeps what another process holds while this one settles the held file', async () => {
    // Two module instances: two in-process session locks, as in two proxies.
    const other = await modules();
    const own = await modules();
    await own.appendNativeTelemetry(SESSION, 'logsJson', nativeLine('first'));
    const status = (await own.readStatus(SESSION))!;
    status.reduction = true; // decided here, not on disk yet: the other process still holds what it gets
    let appended: Promise<unknown> = Promise.resolve();
    state.afterHeldRead = async () => {
      appended = other.appendNativeTelemetry(SESSION, 'logsJson', nativeLine('second'));
      await Promise.race([appended, new Promise((resolve) => setTimeout(resolve, 200))]);
    };

    await own.settleHeldNativeLocked(SESSION, status);
    await appended;

    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toContain('first');
    expect(await readFile(at('otel_logs.ndjson.held'), 'utf-8')).toBe(nativeLine('second'));
    expect((await names()).filter((name) => name.endsWith('.lock'))).toEqual([]);
  });

  it('holds a new piece behind a held file whose stat fails', async () => {
    const { appendNativeTelemetry, appendSpool } = await modules();
    await appendSpool(SESSION, 'hooks', plainHook, ['A']);
    state.unstatable = 'otel_metrics.ndjson.held';

    expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine())).toBe('held');

    expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson`);
  });

  describe('reduceUnforwardedNativeLocked', () => {
    /** A spool with one native stream file, `prefix` forwarded (the cursor at its end) and `tail` not. */
    async function spoolWith(extension: string, prefix: string | Buffer, tail: string | Buffer, stream: 'logsJson' | 'logs') {
      const { createStatus } = await modules();
      await mkdir(spool, { recursive: true });
      await writeFile(at(extension), Buffer.concat([Buffer.from(prefix), Buffer.from(tail)]));
      const status = createStatus();
      status.cursors[stream] = Buffer.byteLength(prefix);
      return status;
    }

    it('reduces the JSON tail past the cursor and leaves the bytes before it unchanged', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const prefix = nativeLine('forwarded');
      const status = await spoolWith('otel_logs.ndjson', prefix, nativeLine('tail-1') + nativeLine('tail-2'), 'logsJson');

      await reduceUnforwardedNativeLocked(SESSION, status);

      const file = await readFile(at('otel_logs.ndjson'));
      expect(file.subarray(0, Buffer.byteLength(prefix)).toString()).toBe(prefix);
      const tail = file.subarray(Buffer.byteLength(prefix)).toString();
      expect(tail.trimEnd().split('\n')).toHaveLength(2);
      expect(tail).toContain('tail-1');
      expect(tail).toContain('tail-2');
      expect(tail).not.toContain(SECRET);
      expect(tail).not.toContain(EMAIL);
      expect(status.cursors.logsJson).toBe(Buffer.byteLength(prefix));
      expect(status.lastLoss).toBeUndefined();
      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson.reducing`);
    });

    it('leaves out a tail line that cannot be reduced', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const status = await spoolWith('otel_logs.ndjson', '', 'garbage\n' + nativeLine('kept'), 'logsJson');

      await reduceUnforwardedNativeLocked(SESSION, status);

      const text = await readFile(at('otel_logs.ndjson'), 'utf-8');
      expect(text).not.toContain('garbage');
      expect(text).toContain('kept');
    });

    it('truncates a protobuf tail to the cursor', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const status = await spoolWith('otel_logs.bin', 'FORWARDED', 'raw-protobuf-tail', 'logs');

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect((await readFile(at('otel_logs.bin'))).toString()).toBe('FORWARDED');
      expect(status.cursors.logs).toBe(Buffer.byteLength('FORWARDED'));
    });

    /** The local daemon's process: its spool is the one the analytics folder is moved from. */
    async function localModules() {
      const loaded = await modules();
      const { localSpoolRoot } = await import('../analytics-folder-paths.js');
      spool = localSpoolRoot();
      loaded.useSpoolRoot(spool);
      return loaded;
    }

    it('ignores a move marker left by the local mode when the spool is the proxy\'s', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const status = await spoolWith('otel_logs.ndjson', '', nativeLine(), 'logsJson');
      await mkdir(join(home, 'analytics', 'sessions'), { recursive: true });
      await writeFile(join(home, 'analytics', 'sessions', `${SESSION}.moving`), '{}');

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    });

    it('does nothing while the session has a move marker', async () => {
      const { reduceUnforwardedNativeLocked } = await localModules();
      const status = await spoolWith('otel_logs.ndjson', '', nativeLine(), 'logsJson');
      const folder = join(home, 'analytics', 'sessions');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${SESSION}.moving`), '{}');

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toBe(nativeLine());
      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson.reducing`);
    });

    it('does nothing when the move marker cannot be checked', async () => {
      const { reduceUnforwardedNativeLocked } = await localModules();
      const status = await spoolWith('otel_logs.ndjson', '', nativeLine(), 'logsJson');
      state.unstatable = '.moving';

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).toBe(nativeLine());
    });

    it('carries over, reduced, bytes appended between the copy and the rename', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const status = await spoolWith('otel_logs.ndjson', '', nativeLine('before'), 'logsJson');
      state.afterCopy = () => appendFile(at('otel_logs.ndjson'), nativeLine('during'));

      await reduceUnforwardedNativeLocked(SESSION, status);

      const text = await readFile(at('otel_logs.ndjson'), 'utf-8');
      expect(text).toContain('before');
      expect(text).toContain('during');
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(EMAIL);
    });

    it('discards a stream it cannot rewrite: cursor to the end, loss recorded, no leftover copy', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const raw = nativeLine('unreducible');
      const status = await spoolWith('otel_logs.ndjson', '', raw, 'logsJson');
      state.failRename = true;

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect(status.cursors.logsJson).toBe(Buffer.byteLength(raw));
      expect(status.lastLoss).toMatchObject({ reason: 'native_unreduced_discard', stream: 'logsJson', bytes: Buffer.byteLength(raw) });
      expect(await names()).not.toContain(`${SESSION}.otel_logs.ndjson.reducing`);
    });

    it('records the loss of a tail it cannot open, instead of taking it for empty', async () => {
      const { reduceUnforwardedNativeLocked } = await modules();
      const raw = nativeLine('unread');
      const status = await spoolWith('otel_logs.ndjson', '', raw, 'logsJson');
      state.failOpen = true;

      await reduceUnforwardedNativeLocked(SESSION, status);

      expect(status.lastLoss).toMatchObject({ reason: 'native_unreduced_discard', stream: 'logsJson', bytes: Buffer.byteLength(raw) });
      expect(loggerMock.warn).toHaveBeenCalled();
    });

    it('is never a session or a stream by its leftover copy, and deleteSession removes it', async () => {
      const { deleteSession, listSessionIds, createStatus, writeStatus } = await modules();
      await mkdir(spool, { recursive: true });
      await writeFile(at('otel_logs.ndjson.reducing'), 'leftover');
      expect(await listSessionIds()).toEqual([]);

      await writeStatus(SESSION, createStatus());
      await writeFile(at('otel_logs.ndjson'), nativeLine());
      expect(await deleteSession(SESSION)).toBe(true);

      expect(await names()).toEqual([]);
    });
  });
});
