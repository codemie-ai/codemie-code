/**
 * Spool I/O: atomic hook ingest with project binding, and the locked snapshots.
 * Real temp spool root, real session lock.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ root: '', failNextAppend: false, unreadable: '' }));

// Real fs, except appendFile can be told to reject once (the bytes-landing step of appendSpool),
// and readFile rejects with EACCES for the path in `state.unreadable`.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      if (state.unreadable && String(args[0]) === state.unreadable) {
        return Promise.reject(Object.assign(new Error('EACCES: simulated unreadable file'), { code: 'EACCES' }));
      }
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    appendFile: (...args: Parameters<typeof actual.appendFile>): Promise<void> => {
      if (state.failNextAppend) {
        state.failNextAppend = false;
        return Promise.reject(new Error('ENOSPC: simulated append failure'));
      }
      return actual.appendFile(...args);
    },
  };
});

vi.mock('../spool-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spool-paths.js')>();
  const { join: pathJoin } = await import('node:path');
  return {
    ...actual,
    spoolRoot: (): string => state.root,
    streamFile: (sessionId: string, stream: string): string => {
      const ext: Record<string, string> = {
        hooks: '.hooks.ndjson',
        logs: '.otel_logs.bin',
        metrics: '.otel_metrics.bin',
        traces: '.otel_traces.bin',
        logsJson: '.otel_logs.ndjson',
        metricsJson: '.otel_metrics.ndjson',
        tracesJson: '.otel_traces.ndjson',
      };
      return pathJoin(state.root, sessionId + ext[stream]);
    },
    statusFile: (sessionId: string): string => pathJoin(state.root, sessionId + '.status'),
  };
});

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const SESSION = 'sess-1';

/** One spool line as the daemon stores it: envelope around the wire event. */
function hookLine(project?: string): string {
  const event: Record<string, unknown> = { type: 'agent.tool.end', session_id: SESSION };
  if (project !== undefined) event['codemie_project_name'] = project;
  return JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) }) + '\n';
}

const file = (name: string): string => join(state.root, `${SESSION}.${name}`);

const COMMAND = 'echo private';
/** An OTLP/JSON export with command text in it, which its reduction removes. */
const nativeLine = JSON.stringify({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
    { key: 'tool_parameters', value: { stringValue: JSON.stringify({ skill_name: 'review', bash_command: COMMAND }) } },
  ] }] }] }],
}) + '\n';

describe('appendSpool — project binding', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-io-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  it('records a conflict for a mixed first batch and binds nothing', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');

    await appendSpool(SESSION, 'hooks', hookLine('A') + hookLine('B'), ['A', 'B']);

    const status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.project).toBeUndefined();
  });

  it('records a late conflict after the cursor advanced over bound hooks', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus, advanceCursor } = await import('../session-status.js');

    const first = hookLine('A');
    await appendSpool(SESSION, 'hooks', first, ['A']);
    await advanceCursor(SESSION, 'hooks', Buffer.byteLength(first));
    expect((await readStatus(SESSION))?.project).toBe('A');

    await appendSpool(SESSION, 'hooks', hookLine('B'), ['B']);

    const status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.cursors.hooks).toBe(Buffer.byteLength(first));
  });

  it('keeps the binding and the conflict across a restart', async () => {
    const { appendSpool } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);

    vi.resetModules();
    let { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.project).toBe('A');

    const io = await import('../spool-io.js');
    await io.appendSpool(SESSION, 'hooks', hookLine('B'), ['B']);

    vi.resetModules();
    ({ readStatus } = await import('../session-status.js'));
    expect((await readStatus(SESSION))?.projectConflict).toEqual(['A', 'B']);
  });

  it('treats another case as the same project, keeps the first spelling, ignores blanks', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');

    await appendSpool(SESSION, 'hooks', hookLine(''), ['', '  ']);
    let status = await readStatus(SESSION);
    expect(status?.project).toBeUndefined();
    expect(status?.projectConflict).toBeUndefined();

    await appendSpool(SESSION, 'hooks', hookLine('Alpha'), ['Alpha']);
    await appendSpool(SESSION, 'hooks', hookLine('ALPHA'), ['ALPHA', '']);
    status = await readStatus(SESSION);
    expect(status?.project).toBe('Alpha');
    expect(status?.projectConflict).toBeUndefined();
  });

  describe('legacy session (status without projectScanned, hooks file present)', () => {
    async function seedLegacy(lines: string): Promise<void> {
      const { writeStatus, createStatus } = await import('../session-status.js');
      await writeFile(file('hooks.ndjson'), lines);
      await writeStatus(SESSION, createStatus());
    }

    it('binds the single project found on disk and persists it', async () => {
      await seedLegacy(hookLine('A') + hookLine('a'));
      const { appendSpool } = await import('../spool-io.js');
      const { readStatus } = await import('../session-status.js');

      await appendSpool(SESSION, 'hooks', hookLine(), []);

      const status = await readStatus(SESSION);
      expect(status).toMatchObject({ project: 'A', projectScanned: true });
      expect(status?.projectConflict).toBeUndefined();
    });

    it('records a conflict when the disk holds two projects', async () => {
      await seedLegacy(hookLine('A') + hookLine('B'));
      const { appendSpool } = await import('../spool-io.js');
      const { readStatus } = await import('../session-status.js');

      await appendSpool(SESSION, 'hooks', hookLine(), []);

      expect((await readStatus(SESSION))?.projectConflict).toEqual(['A', 'B']);
    });

    it('stays unbound for blank names and never rescans', async () => {
      await seedLegacy(hookLine('') + hookLine());
      const { appendSpool } = await import('../spool-io.js');
      const { readStatus } = await import('../session-status.js');

      await appendSpool(SESSION, 'hooks', hookLine(), []);
      let status = await readStatus(SESSION);
      expect(status?.projectScanned).toBe(true);
      expect(status?.project).toBeUndefined();
      expect(status?.projectConflict).toBeUndefined();

      await appendFile(file('hooks.ndjson'), hookLine('A') + hookLine('B'));
      await appendSpool(SESSION, 'hooks', hookLine(), []);
      status = await readStatus(SESSION);
      expect(status?.project).toBeUndefined();
      expect(status?.projectConflict).toBeUndefined();
    });
  });

  it('still appends the hook bytes on conflict and resets the cursor of a recreated file', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus, writeStatus, createStatus } = await import('../session-status.js');
    await appendSpool(SESSION, 'hooks', hookLine('A') + hookLine('B'), ['A', 'B']);
    const before = Buffer.byteLength(hookLine('A') + hookLine('B'));

    await appendSpool(SESSION, 'hooks', hookLine('C'), ['C']);

    const { readFile } = await import('node:fs/promises');
    expect((await readFile(file('hooks.ndjson'))).length).toBe(before + Buffer.byteLength(hookLine('C')));

    await rm(file('hooks.ndjson'));
    const status = (await readStatus(SESSION)) ?? createStatus();
    status.cursors.hooks = 999;
    await writeStatus(SESSION, status);

    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);

    expect((await readStatus(SESSION))?.cursors.hooks).toBe(0);
  });

  it('records the conflict before the bytes land, so a failed append is retried safely', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const { readFile } = await import('node:fs/promises');
    const first = hookLine('A');
    const conflicting = hookLine('B');
    await appendSpool(SESSION, 'hooks', first, ['A']); // bound to A, projectScanned true

    state.failNextAppend = true;
    await expect(appendSpool(SESSION, 'hooks', conflicting, ['B'])).rejects.toThrow(/ENOSPC/);

    expect((await readStatus(SESSION))?.projectConflict).toEqual(['A', 'B']);
    expect(await readFile(file('hooks.ndjson'), 'utf-8')).toBe(first);

    await appendSpool(SESSION, 'hooks', conflicting, ['B']); // client retries the same batch

    expect((await readStatus(SESSION))?.projectConflict).toEqual(['A', 'B']);
    expect(await readFile(file('hooks.ndjson'), 'utf-8')).toBe(first + conflicting);
  });

  it('keeps the OTEL append path unchanged', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');

    await appendSpool(SESSION, 'logs', Buffer.from('abc'));

    const status = await readStatus(SESSION);
    expect(status?.cursors).toEqual({
      hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0,
    });
    expect(status?.projectScanned).toBeUndefined();
  });
});

describe('snapshots — project gate under the lock', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-gate-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  // Distinct sizes per stream, so a cursor parked at the wrong stream's EOF cannot pass.
  const JSON_SEED = {
    logsJson: '{"x":1}\n',
    metricsJson: '{"x":1}\n{"x":2}\n',
    tracesJson: '{"x":1}\n{"x":2}\n{"x":3}\n',
  } as const;

  async function seedOtel(): Promise<void> {
    const { appendSpool } = await import('../spool-io.js');
    await appendSpool(SESSION, 'logs', Buffer.from('L'));
    await appendSpool(SESSION, 'metrics', Buffer.from('MM'));
    await appendSpool(SESSION, 'traces', Buffer.from('TTT'));
    await appendSpool(SESSION, 'logsJson', JSON_SEED.logsJson);
    await appendSpool(SESSION, 'metricsJson', JSON_SEED.metricsJson);
    await appendSpool(SESSION, 'tracesJson', JSON_SEED.tracesJson);
  }

  async function expectAllCursorsAtEof(hooksSize: number): Promise<void> {
    const { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.cursors).toEqual({
      hooks: hooksSize,
      logs: 1,
      metrics: 2,
      traces: 3,
      logsJson: Buffer.byteLength(JSON_SEED.logsJson),
      metricsJson: Buffer.byteLength(JSON_SEED.metricsJson),
      tracesJson: Buffer.byteLength(JSON_SEED.tracesJson),
    });
  }

  it('CR001: a stamp loss is persisted as stampLoss with its specific reason, without spooling anything or touching lastLoss', async () => {
    const { recordStampLoss } = await import('../spool-io.js');
    const { readStatus, updateStatus } = await import('../session-status.js');
    await recordStampLoss(SESSION, 'no_credentials', 3, 1_000);
    let status = await readStatus(SESSION);
    expect(status?.stampLoss).toEqual({ reason: 'no_credentials', at: 1_000, events: 3 });
    expect(status?.lastLoss).toBeUndefined();

    // Earlier retention/delivery evidence survives a later stamp failure.
    await updateStatus(SESSION, (st) => {
      st.lastLoss = { reason: 'delivery_rejected', at: 1_500, bytes: 77, detail: 'http_413' };
    });
    await recordStampLoss(SESSION, 'evidence_capacity', 1, 2_000);
    status = await readStatus(SESSION);
    expect(status?.lastLoss).toEqual({ reason: 'delivery_rejected', at: 1_500, bytes: 77, detail: 'http_413' });
    expect(status?.stampLoss).toEqual({ reason: 'evidence_capacity', at: 2_000, events: 1 });
  });

  it('CR001b: an unsafe or oversized reason is bounded to stamp_invalid (no body/path text is kept)', async () => {
    const { recordStampLoss } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await recordStampLoss(SESSION, 'C:\\Users\\me\\x', 1, 1_000);
    expect((await readStatus(SESSION))?.stampLoss?.reason).toBe('stamp_invalid');
    await recordStampLoss(SESSION, 'a'.repeat(200), 1, 2_000);
    expect((await readStatus(SESSION))?.stampLoss?.reason).toBe('stamp_invalid');
  });

  it('CR001c: on a fresh install the epoch exists before the first status, so the session is never pre-epoch', async () => {
    const { readFile: read, stat } = await import('node:fs/promises');
    const { recordStampLoss } = await import('../spool-io.js');
    const { sessionBirthMs, isPreEpoch } = await import('../epoch.js');
    // No epoch.json yet (fresh state root): a stamp loss is the FIRST spool write.
    await expect(read(join(state.root, 'epoch.json'), 'utf-8')).rejects.toThrow();
    await recordStampLoss(SESSION, 'no_owner', 1);
    const epoch = (JSON.parse(await read(join(state.root, 'epoch.json'), 'utf-8')) as { created: number }).created;
    const statusBirth = (await stat(join(state.root, `${SESSION}.status`))).birthtimeMs;
    // File birth times come from the kernel's coarse clock and can trail Date.now() by several ms.
    expect(epoch).toBeLessThanOrEqual(statusBirth + 50);
    expect(isPreEpoch(await sessionBirthMs(SESSION), epoch)).toBe(false);
  });

  it('CR003: a limit bounds the read to a window and reports that more follows', async () => {
    const { appendSpool, snapshotPendingBytes } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    await appendSpool(SESSION, 'logs', Buffer.from('0123456789'));
    const win = await snapshotPendingBytes(SESSION, 'logs', 4);
    expect(win?.bytes.toString()).toBe('0123');
    expect(win?.more).toBe(true);
    const all = await snapshotPendingBytes(SESSION, 'logs', 100);
    expect(all?.bytes.length).toBe(10);
    expect(all?.more).toBe(false);
  });

  it('returns bytes plus the project for a bound session', async () => {
    const { appendSpool, snapshotPendingBytes, snapshotPendingHookRecords } = await import(
      '../spool-io.js'
    );
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    await seedOtel();

    const hooks = await snapshotPendingHookRecords(SESSION);
    const logs = await snapshotPendingBytes(SESSION, 'logs');

    expect(hooks).toMatchObject({ project: 'A', cursor: 0 });
    expect(hooks?.records).toHaveLength(1);
    expect(logs?.project).toBe('A');
    expect(logs?.bytes.toString()).toBe('L');
  });

  it('returns null and discards every stream for a conflicted session', async () => {
    const { appendSpool, snapshotPendingBytes, snapshotPendingHookRecords } = await import(
      '../spool-io.js'
    );
    const hooks = hookLine('A') + hookLine('B');
    await appendSpool(SESSION, 'hooks', hooks, ['A', 'B']);
    await seedOtel();

    expect(await snapshotPendingBytes(SESSION, 'logs')).toBeNull();
    await expectAllCursorsAtEof(Buffer.byteLength(hooks));
    const { readStatus } = await import('../session-status.js');
    const jsonBytes = Object.values(JSON_SEED).reduce((sum, s) => sum + Buffer.byteLength(s), 0);
    const loss = (await readStatus(SESSION))?.lastLoss;
    expect(loss).toMatchObject({
      reason: 'project_conflict_discard',
      stream: 'hooks',
      bytes: Buffer.byteLength(hooks) + 6 + jsonBytes,
    });
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    expect((await readStatus(SESSION))?.lastLoss).toEqual(loss); // a repeat moves 0 bytes and keeps the record
  });

  it('returns null and discards every stream for an unbound session', async () => {
    const { appendSpool, snapshotPendingBytes, snapshotPendingHookRecords } = await import(
      '../spool-io.js'
    );
    const hooks = hookLine('') + hookLine();
    await appendSpool(SESSION, 'hooks', hooks, ['']);
    await seedOtel();

    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    await expectAllCursorsAtEof(Buffer.byteLength(hooks));
    expect(await snapshotPendingBytes(SESSION, 'traces')).toBeNull();
  });

  it('runs the legacy scan from the snapshot: a single name binds, two conflict', async () => {
    const { snapshotPendingBytes } = await import('../spool-io.js');
    const { writeStatus, createStatus, readStatus } = await import('../session-status.js');
    await writeFile(file('hooks.ndjson'), hookLine('A'));
    await writeFile(file('otel_logs.bin'), 'L');
    await writeStatus(SESSION, createStatus());

    const bound = await snapshotPendingBytes(SESSION, 'logs');
    expect(bound?.project).toBe('A');
    expect(await readStatus(SESSION)).toMatchObject({ project: 'A', projectScanned: true });

    await rm(file('status'));
    await writeFile(file('hooks.ndjson'), hookLine('A') + hookLine('B'));
    await writeStatus(SESSION, createStatus());

    expect(await snapshotPendingBytes(SESSION, 'logs')).toBeNull();
    const status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.cursors.logs).toBe(1);
  });

  it('nulls all three OTLP snapshots after a late conflict', async () => {
    const { appendSpool, snapshotPendingBytes } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    await seedOtel();
    await appendSpool(SESSION, 'hooks', hookLine('B'), ['B']);

    expect(await snapshotPendingBytes(SESSION, 'logs')).toBeNull();
    expect(await snapshotPendingBytes(SESSION, 'metrics')).toBeNull();
    expect(await snapshotPendingBytes(SESSION, 'traces')).toBeNull();
    const { readStatus } = await import('../session-status.js');
    const jsonBytes = Object.values(JSON_SEED).reduce((sum, s) => sum + Buffer.byteLength(s), 0);
    expect((await readStatus(SESSION))?.lastLoss).toMatchObject({
      reason: 'project_conflict_discard',
      stream: 'logs', // the hooks prefix is not discarded
      bytes: 6 + jsonBytes,
    });
  });

  it('nulls all three masked-JSON snapshots after a late conflict and parks their cursors at EOF', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    await seedOtel();
    await appendSpool(SESSION, 'hooks', hookLine('B'), ['B']);

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toBeNull();
    expect(await snapshotPendingNdjsonRecords(SESSION, 'metricsJson')).toBeNull();
    expect(await snapshotPendingNdjsonRecords(SESSION, 'tracesJson')).toBeNull();
    const { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.cursors).toMatchObject({
      logs: 1,
      metrics: 2,
      traces: 3,
      logsJson: Buffer.byteLength(JSON_SEED.logsJson),
      metricsJson: Buffer.byteLength(JSON_SEED.metricsJson),
      tracesJson: Buffer.byteLength(JSON_SEED.tracesJson),
    });
  });

  it('isSendAllowed is true for the snapshotted range while bound and false after a conflict without a seal', async () => {
    const { appendSpool, isSendAllowed } = await import('../spool-io.js');
    const range = { cursor: 0, end: 1, filtered: false };
    expect(await isSendAllowed(SESSION, 'hooks', 'A', range)).toBe(false); // no status

    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    expect(await isSendAllowed(SESSION, 'hooks', 'a', range)).toBe(true);
    expect(await isSendAllowed(SESSION, 'hooks', 'B', range)).toBe(false);
    expect(await isSendAllowed(SESSION, 'hooks', 'A', { ...range, cursor: 5, end: 9 })).toBe(false); // not the next range
    expect(await isSendAllowed(SESSION, 'hooks', 'A', { ...range, filtered: true })).toBe(false); // bound: unfiltered only

    // a session that never had a bound project has no seal: after a conflict nothing may go out
    await rm(file('status'));
    await rm(file('hooks.ndjson'));
    await appendSpool(SESSION, 'hooks', hookLine('B') + hookLine('C'), ['B', 'C']);
    expect(await isSendAllowed(SESSION, 'hooks', 'B', range)).toBe(false);
    expect(await isSendAllowed(SESSION, 'hooks', 'C', range)).toBe(false);
  });

  it('isSendAllowed refuses a held session and keeps the exact cursor/range equality once the hold clears', async () => {
    const { appendSpool, isSendAllowed } = await import('../spool-io.js');
    const { updateStatus } = await import('../session-status.js');
    const range = { cursor: 0, end: 1, filtered: false };
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
    await updateStatus(SESSION, (s) => {
      s.holds = { session: { reason: 'stamp_invalid', since: 1 } };
    });
    expect(await isSendAllowed(SESSION, 'hooks', 'A', range)).toBe(false);

    await updateStatus(SESSION, (s) => {
      delete s.holds;
    });
    expect(await isSendAllowed(SESSION, 'hooks', 'A', range)).toBe(true);
    expect(await isSendAllowed(SESSION, 'hooks', 'A', { ...range, cursor: 1, end: 2 })).toBe(false);
  });

  it('a held session snapshot returns nothing and discards nothing', async () => {
    const { snapshotPendingBytes, snapshotPendingHookRecords } = await import('../spool-io.js');
    const { readStatus, updateStatus } = await import('../session-status.js');
    await seedOtel();
    await updateStatus(SESSION, (s) => {
      s.holds = { session: { reason: 'stamp_pending', since: 1 } };
    });
    expect(await snapshotPendingBytes(SESSION, 'logs')).toBeNull();
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    expect((await readStatus(SESSION))?.cursors).toEqual({ hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 });
  });

  it('AC8: an evidence session without a project is snapshotted under no project and not discarded', async () => {
    const { appendSpool, isSendAllowed, snapshotPendingBytes, snapshotPendingHookRecords } = await import('../spool-io.js');
    const { readStatus, updateStatus } = await import('../session-status.js');
    const line = hookLine('');
    await appendSpool(SESSION, 'hooks', line, ['']);
    await seedOtel();
    await updateStatus(SESSION, (s) => {
      s.sendMode = 'evidence';
    });

    expect(await snapshotPendingHookRecords(SESSION)).toMatchObject({ project: '', cursor: 0, records: [line.trim()] });
    expect(await snapshotPendingBytes(SESSION, 'logs')).toMatchObject({ project: '', cursor: 0 });
    expect(await isSendAllowed(SESSION, 'logs', '', { cursor: 0, end: 1, filtered: false })).toBe(true);
    expect((await readStatus(SESSION))?.cursors).toEqual({ hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 });
  });
});

describe('holds, losses and the epoch', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-holds-'));
    delete process.env.OTLP_HELD_RETENTION_MINUTES;
  });
  afterEach(async () => {
    delete process.env.OTLP_HELD_RETENTION_MINUTES;
    await rm(state.root, { recursive: true, force: true });
  });

  it('noteStreamHold persists the first-hold time, clears on null, and past heldRetentionMs records a loss for that stream only', async () => {
    const { appendSpool, noteStreamHold } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const { heldRetentionMs } = await import('../spool-config.js');
    const { logger } = await import('@/utils/logger.js');
    expect(heldRetentionMs()).toBe(24 * 3_600_000);
    await appendSpool(SESSION, 'logs', Buffer.from('LLLL'));
    await appendSpool(SESSION, 'traces', Buffer.from('TT'));

    expect(await noteStreamHold(SESSION, 'logs', 'session_mismatch', 1_000)).toBe('held');
    expect(await noteStreamHold(SESSION, 'logs', 'otlp_unparseable', 2_000)).toBe('held');
    expect((await readStatus(SESSION))?.holds?.logs).toEqual({ reason: 'otlp_unparseable', since: 1_000 });

    expect(await noteStreamHold(SESSION, 'logs', 'otlp_unparseable', 1_000 + heldRetentionMs())).toBe('lost');
    const status = await readStatus(SESSION);
    expect(status?.cursors).toEqual({ hooks: 0, logs: 4, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 });
    expect(status?.holds?.logs).toBeUndefined();
    expect(status?.lastLoss).toEqual({ reason: 'otlp_unparseable', at: 1_000 + heldRetentionMs(), bytes: 4 });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('dropped'), expect.anything());

    await noteStreamHold(SESSION, 'traces', 'session_id_absent', 5);
    expect(await noteStreamHold(SESSION, 'traces', null, 6)).toBe('clear');
    expect((await readStatus(SESSION))?.holds).toBeUndefined();
  });

  it('heldRetentionMs is a lazy env knob', async () => {
    const { heldRetentionMs } = await import('../spool-config.js');
    process.env.OTLP_HELD_RETENTION_MINUTES = '2';
    expect(heldRetentionMs()).toBe(120_000);
  });

  it('epoch.json is written once, atomically, and an existing epoch always wins', async () => {
    const { readOrCreateEpoch } = await import('../epoch.js');
    const { readFile: read } = await import('node:fs/promises');
    expect(await readOrCreateEpoch(5_000)).toBe(5_000);
    expect(await readOrCreateEpoch(9_000)).toBe(5_000);
    expect(JSON.parse(await read(join(state.root, 'epoch.json'), 'utf-8'))).toEqual({ v: 1, created: 5_000 });

    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-epoch-'));
    await writeFile(join(state.root, 'epoch.json'), JSON.stringify({ v: 1, created: 42 }));
    expect(await readOrCreateEpoch(9_000)).toBe(42);
  });

  it('an unreadable epoch makes nothing pre-epoch; isPreEpoch needs a known birth before the epoch', async () => {
    const { readOrCreateEpoch, isPreEpoch } = await import('../epoch.js');
    await writeFile(join(state.root, 'epoch.json'), 'garbage');
    expect(await readOrCreateEpoch(9_000)).toBe(0);
    expect(isPreEpoch(100, 0)).toBe(false);
    expect(isPreEpoch(0, 100)).toBe(false);
    expect(isPreEpoch(100_000, 100_000)).toBe(false);
    // a 1 s margin absorbs coarse filesystem clocks: a birth right at the epoch is not legacy
    expect(isPreEpoch(99_500, 100_000)).toBe(false);
    expect(isPreEpoch(99_000, 100_000)).toBe(true);
  });

  it('appendSpool writes the epoch before the first status, so a new session is never pre-epoch', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readOrCreateEpoch, sessionBirthMs, isPreEpoch } = await import('../epoch.js');
    await appendSpool(SESSION, 'logs', Buffer.from('L'));
    const epoch = await readOrCreateEpoch();
    expect(epoch).toBeGreaterThan(0);
    const birth = await sessionBirthMs(SESSION);
    expect(birth).toBeGreaterThan(0);
    expect(isPreEpoch(birth, epoch)).toBe(false);
    expect(isPreEpoch(birth, epoch + 3_600_000)).toBe(true);
  });
});

describe('snapshotPendingNdjsonRecords — masked-JSON OTEL streams', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-ndjson-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  async function bindToA(): Promise<void> {
    const { appendSpool } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);
  }

  it('returns only the complete records of a bound session and cuts the half-written tail', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await bindToA();
    await appendSpool(SESSION, 'logsJson', '{"a":1}\n{"b":');

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toEqual({
      project: 'A',
      cursor: 0,
      records: ['{"a":1}'],
      byteLength: 8,
    });
  });

  it('returns null without touching the cursor while no record is complete yet', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await bindToA();
    await appendSpool(SESSION, 'logsJson', '{"b":');

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toBeNull();
    expect((await readStatus(SESSION))?.cursors.logsJson).toBe(0);
  });

  it('resumes from the acknowledged cursor and picks up the tail once its newline lands', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { advanceCursor } = await import('../session-status.js');
    await bindToA();
    await appendSpool(SESSION, 'logsJson', '{"a":1}\n{"b":');
    const first = await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    await advanceCursor(SESSION, 'logsJson', (first?.cursor ?? 0) + (first?.byteLength ?? 0));

    await appendSpool(SESSION, 'logsJson', '2}\n{"c":3}\n');

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toEqual({
      project: 'A',
      cursor: 8,
      records: ['{"b":2}', '{"c":3}'],
      byteLength: 16,
    });
  });

  it('counts blank lines in byteLength but never returns them as records', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await bindToA();
    await appendSpool(SESSION, 'metricsJson', '{"a":1}\n\n');

    expect(await snapshotPendingNdjsonRecords(SESSION, 'metricsJson')).toMatchObject({
      records: ['{"a":1}'],
      byteLength: 9,
    });
  });

  it('keeps each JSON stream on its own file and cursor', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await bindToA();
    await appendSpool(SESSION, 'logsJson', '{"l":1}\n');
    await appendSpool(SESSION, 'tracesJson', '{"t":1}\n{"t":2}\n');

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toMatchObject({ records: ['{"l":1}'] });
    expect(await snapshotPendingNdjsonRecords(SESSION, 'tracesJson')).toMatchObject({
      records: ['{"t":1}', '{"t":2}'],
    });
    expect(await snapshotPendingNdjsonRecords(SESSION, 'metricsJson')).toBeNull();
  });

  it('returns null for a conflicted session and parks the JSON cursor at EOF', async () => {
    const { appendSpool, snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const records = '{"a":1}\n{"b":2}\n';
    await appendSpool(SESSION, 'hooks', hookLine('A') + hookLine('B'), ['A', 'B']);
    await appendSpool(SESSION, 'logsJson', records);

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toBeNull();
    expect((await readStatus(SESSION))?.cursors.logsJson).toBe(Buffer.byteLength(records));
  });
});

describe('hooks seal — provably-original hooks survive a project switch', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-seal-'));
    delete process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
    vi.resetModules(); // the once-per-session warn memory lives in the module
  });
  afterEach(async () => {
    delete process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
    vi.clearAllMocks();
    await rm(state.root, { recursive: true, force: true });
  });

  const bytes = (...lines: string[]): number => Buffer.byteLength(lines.join(''));

  /** Bound to A with two A hooks and a blank one, OTLP on all three streams, then a B hook. */
  async function switchToB(): Promise<{ a1: string; blank: string; a2: string; b: string; sealEnd: number }> {
    const { appendSpool } = await import('../spool-io.js');
    const a1 = hookLine('A');
    const blank = hookLine();
    const a2 = hookLine('a');
    const b = hookLine('B');
    await appendSpool(SESSION, 'hooks', a1, ['A']);
    await appendSpool(SESSION, 'hooks', blank, ['']);
    await appendSpool(SESSION, 'hooks', a2, ['a']);
    await appendSpool(SESSION, 'logs', Buffer.from('L')); // arrived BEFORE the conflicting hook
    await appendSpool(SESSION, 'metrics', Buffer.from('MM'));
    await appendSpool(SESSION, 'traces', Buffer.from('TTT'));
    await appendSpool(SESSION, 'hooks', b, ['B']);
    return { a1, blank, a2, b, sealEnd: bytes(a1, blank, a2) };
  }

  it('writes the seal with the exact size before the conflicting append, and before its bytes', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const { readFile } = await import('node:fs/promises');
    const a = hookLine('A');
    const b = hookLine('B');
    await appendSpool(SESSION, 'hooks', a, ['A']);

    state.failNextAppend = true;
    await expect(appendSpool(SESSION, 'hooks', b, ['B'])).rejects.toThrow(/ENOSPC/);

    const sealed = (await readStatus(SESSION))?.projectSeal;
    expect(sealed).toEqual({ v: 1, project: 'A', hooksEnd: bytes(a) });
    expect(await readFile(file('hooks.ndjson'), 'utf-8')).toBe(a);

    await appendSpool(SESSION, 'hooks', b, ['B']); // retried batch lands after the seal
    expect((await readStatus(SESSION))?.projectSeal).toEqual(sealed);
    expect(await readFile(file('hooks.ndjson'), 'utf-8')).toBe(a + b);
  });

  it('writes no seal when nothing was bound or the conflict comes from a legacy scan', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus, writeStatus, createStatus } = await import('../session-status.js');
    await appendSpool(SESSION, 'hooks', hookLine('A') + hookLine('B'), ['A', 'B']); // mixed first batch
    let status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.projectSeal).toBeUndefined();
    expect(status?.lastLoss).toBeUndefined(); // detection alone discards nothing

    await rm(file('status'));
    await rm(file('hooks.ndjson'));
    await writeFile(file('hooks.ndjson'), hookLine('A') + hookLine('B'));
    await writeStatus(SESSION, createStatus());
    await appendSpool(SESSION, 'hooks', hookLine(), []);
    status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.projectSeal).toBeUndefined();
    expect(status?.lastLoss).toBeUndefined();
  });

  it('sends only records that are provably A below the seal; blank and later records are consumed unsent', async () => {
    const { snapshotPendingHookRecords } = await import('../spool-io.js');
    const { a1, a2, b, sealEnd } = await switchToB();

    const batch = await snapshotPendingHookRecords(SESSION);

    expect(batch).toMatchObject({ project: 'A', cursor: 0, byteLength: sealEnd, dropped: 1 });
    expect(batch?.records).toEqual([a1.trim(), a2.trim()]);
    expect(batch?.records).not.toContain(b.trim());
    expect(await snapshotPendingHookRecords(SESSION)).toEqual(batch); // same bytes on every retry
  });

  it('never sends OTLP, including chunks that arrived before the conflicting hook or after the seal', async () => {
    const { appendSpool, snapshotPendingBytes } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await switchToB();

    for (const stream of ['logs', 'metrics', 'traces'] as const) {
      expect(await snapshotPendingBytes(SESSION, stream)).toBeNull();
    }
    expect((await readStatus(SESSION))?.cursors).toMatchObject({ logs: 1, metrics: 2, traces: 3 });

    await appendSpool(SESSION, 'logs', Buffer.from('late'));
    expect(await snapshotPendingBytes(SESSION, 'logs')).toBeNull();
    expect((await readStatus(SESSION))?.cursors.logs).toBe(5);
  });

  it('discards the rest of the hooks once the sealed prefix is consumed, and later hooks never flow', async () => {
    const { appendSpool, snapshotPendingHookRecords } = await import('../spool-io.js');
    const { readStatus, advanceCursor } = await import('../session-status.js');
    const { a1, blank, a2, b, sealEnd } = await switchToB();

    await advanceCursor(SESSION, 'hooks', sealEnd);
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    expect((await readStatus(SESSION))?.cursors.hooks).toBe(bytes(a1, blank, a2, b));
    expect((await readStatus(SESSION))?.lastLoss).toMatchObject({
      reason: 'project_conflict_discard',
      stream: 'hooks',
      bytes: bytes(b) + 6, // the rest of the hooks plus the three OTLP chunks (L, MM, TTT)
    });

    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']); // even an A hook after the conflict
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    expect((await readStatus(SESSION))?.cursors.hooks).toBe(bytes(a1, blank, a2, b, hookLine('A')));
    expect((await readStatus(SESSION))?.lastLoss).toMatchObject({
      reason: 'project_conflict_discard',
      stream: 'hooks',
      bytes: bytes(hookLine('A')), // the later loss wins
    });
  });

  it('completes at the file size when the seal end is beyond the file: no endless wait', async () => {
    const { appendSpool, snapshotPendingHookRecords } = await import('../spool-io.js');
    const { readStatus, writeStatus, advanceCursor } = await import('../session-status.js');
    const a = hookLine('A');
    await appendSpool(SESSION, 'hooks', a, ['A']);
    const status = (await readStatus(SESSION))!;
    status.projectConflict = ['A', 'B'];
    status.projectSeal = { v: 1, project: 'A', hooksEnd: 10_000 };
    await writeStatus(SESSION, status);

    const batch = await snapshotPendingHookRecords(SESSION);
    expect(batch).toMatchObject({ project: 'A', byteLength: bytes(a) });

    await advanceCursor(SESSION, 'hooks', bytes(a));
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
  });

  it('consumes a partial record at the end of the sealed prefix instead of waiting for it', async () => {
    const { appendSpool, snapshotPendingHookRecords } = await import('../spool-io.js');
    const { advanceCursor } = await import('../session-status.js');
    const a = hookLine('A');
    const torn = '{"agentName":"x","hookEvent":"{\\"codemie_pro';
    await appendSpool(SESSION, 'hooks', a, ['A']);
    await appendSpool(SESSION, 'hooks', torn, []); // crash left a partial record
    await appendSpool(SESSION, 'hooks', hookLine('B'), ['B']);

    const first = await snapshotPendingHookRecords(SESSION);
    expect(first?.records).toHaveLength(1);
    await advanceCursor(SESSION, 'hooks', first!.byteLength);

    const second = await snapshotPendingHookRecords(SESSION);
    expect(second).toMatchObject({ records: [], byteLength: Buffer.byteLength(torn) });
    await advanceCursor(SESSION, 'hooks', Buffer.byteLength(a) + second!.byteLength);
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
  });

  it('isSendAllowed lets a sealed session send its hooks prefix, never an OTLP stream or a wider range', async () => {
    const { isSendAllowed } = await import('../spool-io.js');
    const { sealEnd } = await switchToB();
    const range = { cursor: 0, end: sealEnd, filtered: true };

    expect(await isSendAllowed(SESSION, 'hooks', 'A', range)).toBe(true);
    expect(await isSendAllowed(SESSION, 'hooks', 'a', range)).toBe(true);
    expect(await isSendAllowed(SESSION, 'hooks', 'B', range)).toBe(false);
    expect(await isSendAllowed(SESSION, 'hooks', 'A', { ...range, end: sealEnd + 1 })).toBe(false);
    expect(await isSendAllowed(SESSION, 'hooks', 'A', { ...range, cursor: 3 })).toBe(false);
    for (const stream of ['logs', 'metrics', 'traces'] as const) {
      expect(await isSendAllowed(SESSION, stream, 'A', { cursor: 0, end: 1, filtered: false })).toBe(false);
    }
  });

  it('isSendAllowed refuses a stale unfiltered snapshot once the session is sealed, keeping the cursor', async () => {
    const { appendSpool, snapshotPendingHookRecords, isSendAllowed } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const a1 = hookLine('A');
    const blank = hookLine();
    await appendSpool(SESSION, 'hooks', a1, ['A']);
    await appendSpool(SESSION, 'hooks', blank, ['']);

    const bound = await snapshotPendingHookRecords(SESSION); // built while bound: unfiltered, blank included
    expect(bound).toMatchObject({ project: 'A', filtered: false });
    expect(bound?.records).toEqual([a1.trim(), blank.trim()]);

    await appendSpool(SESSION, 'hooks', hookLine('B'), ['B']); // conflict persisted after the snapshot
    const range = { cursor: bound!.cursor, end: bound!.cursor + bound!.byteLength, filtered: bound!.filtered };

    expect(await isSendAllowed(SESSION, 'hooks', 'A', range)).toBe(false);
    expect((await readStatus(SESSION))?.cursors.hooks).toBe(0); // nothing acknowledged or lost

    const sealed = await snapshotPendingHookRecords(SESSION); // the next pass re-snapshots through the filter
    expect(sealed).toMatchObject({ project: 'A', filtered: true, cursor: 0, dropped: 1 });
    expect(sealed?.records).toEqual([a1.trim()]);
    expect(
      await isSendAllowed(SESSION, 'hooks', 'A', { cursor: 0, end: sealed!.byteLength, filtered: sealed!.filtered })
    ).toBe(true);
  });

  it('with OTLP_ALLOW_HOOKS_ONLY_FORWARD=false the sealed prefix is discarded too, as before', async () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'false';
    const { snapshotPendingHookRecords, isSendAllowed } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const { a1, blank, a2, b, sealEnd } = await switchToB();

    expect(await isSendAllowed(SESSION, 'hooks', 'A', { cursor: 0, end: sealEnd, filtered: true })).toBe(false);
    expect(await snapshotPendingHookRecords(SESSION)).toBeNull();
    expect((await readStatus(SESSION))?.cursors.hooks).toBe(bytes(a1, blank, a2, b));
  });

  it('drops a seal that points into an older incarnation of the hooks file, keeping the conflict', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await switchToB();
    expect((await readStatus(SESSION))?.projectSeal).toBeDefined();

    await rm(file('hooks.ndjson'));
    await appendSpool(SESSION, 'hooks', hookLine('A'), ['A']);

    const status = await readStatus(SESSION);
    expect(status?.projectSeal).toBeUndefined();
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.cursors.hooks).toBe(0);
  });

  it('keeps the seal across a daemon restart', async () => {
    const { sealEnd } = await switchToB();

    vi.resetModules();
    const { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.projectSeal).toEqual({ v: 1, project: 'A', hooksEnd: sealEnd });
  });

  it('warns once at the switch and once when the unsent backlog is discarded, not on every tick', async () => {
    const { logger } = await import('@/utils/logger.js');
    const { snapshotPendingBytes } = await import('../spool-io.js');
    await switchToB();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await snapshotPendingBytes(SESSION, 'logs');
    await snapshotPendingBytes(SESSION, 'metrics');
    expect(logger.warn).toHaveBeenCalledTimes(2);

    const { appendSpool } = await import('../spool-io.js');
    await appendSpool(SESSION, 'logs', Buffer.from('more'));
    await snapshotPendingBytes(SESSION, 'logs');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe('applyProjectPolicyLocked — a legacy session without a project', () => {
  const NO_PROJECT_WARNING = '[otlp-spool] session has no CodeMie project: unsent analytics discarded';

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-noproject-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  const streamPath = (id: string, name: string): string => join(state.root, `${id}.${name}`);

  async function seed(id: string, files: Record<string, number>): Promise<void> {
    const { writeStatus, createStatus } = await import('../session-status.js');
    for (const [name, bytes] of Object.entries(files)) {
      await appendFile(streamPath(id, name), 'x'.repeat(bytes));
    }
    await writeStatus(id, { ...createStatus(), projectScanned: true });
  }

  async function applyPolicy(id: string) {
    const { applyProjectPolicyLocked } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const status = await readStatus(id);
    await applyProjectPolicyLocked(id, status!);
    return (await readStatus(id))!;
  }

  it('records the discard as a no_project loss naming the events stream', async () => {
    await seed('np-record', { 'hooks.ndjson': 120, 'otel_logs.bin': 80 });

    const status = await applyPolicy('np-record');

    expect(status.lastLoss).toMatchObject({ reason: 'no_project', bytes: 200, stream: 'hooks' });
    expect(status.lastDiscard).toBeUndefined();
    expect(status.endingDiscard).toBeUndefined();
  });

  it('warns once per session and keeps the later loss', async () => {
    const { logger } = await import('@/utils/logger.js');
    await seed('np-twice', { 'hooks.ndjson': 120 });
    await applyPolicy('np-twice');
    await appendFile(streamPath('np-twice', 'hooks.ndjson'), 'x'.repeat(30));

    const status = await applyPolicy('np-twice');

    expect(status.lastLoss).toMatchObject({ reason: 'no_project', bytes: 30, stream: 'hooks' });
    const warnings = vi.mocked(logger.warn).mock.calls.filter(
      ([message, details]) => message === NO_PROJECT_WARNING && (details as { sessionId?: string }).sessionId === 'np-twice'
    );
    expect(warnings).toEqual([[NO_PROJECT_WARNING, { sessionId: 'np-twice', hooksBytes: 120, otelBytes: 0 }]]);
  });

  it('names the OTel stream when the events were discarded on an earlier tick', async () => {
    await seed('np-otel', { 'hooks.ndjson': 120 });
    await applyPolicy('np-otel');
    await appendFile(streamPath('np-otel', 'otel_metrics.bin'), 'x'.repeat(50));

    const status = await applyPolicy('np-otel');

    expect(status.lastLoss).toMatchObject({ reason: 'no_project', bytes: 50, stream: 'metrics' });
  });
});

describe('snapshots — the unbound reduction hold is bounded (EPMCDME-17748)', () => {
  let home = '';
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-unbound-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-spool-unbound-home-'));
    process.env.CODEMIE_HOME = home;
    process.env.OTLP_HELD_RETENTION_MINUTES = '1';
  });
  afterEach(async () => {
    delete process.env.OTLP_HELD_RETENTION_MINUTES;
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(state.root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  /** An evidence session with native OTel only: no hook has arrived to bind the reduction decision. */
  async function otelOnlyEvidenceSession(): Promise<void> {
    const { createStatus, writeStatus } = await import('../session-status.js');
    await writeStatus(SESSION, { ...createStatus(), sendMode: 'evidence' });
    // An OTLP export: a hold that settles to `on` reduces the stored tail, and a line that is no export would be dropped.
    await writeFile(file('otel_logs.ndjson'), '{"resourceLogs":[]}\n');
  }

  async function ageUnboundHold(): Promise<void> {
    const { readStatus, writeStatus } = await import('../session-status.js');
    const status = (await readStatus(SESSION))!;
    await writeStatus(SESSION, { ...status, unboundSince: Date.now() - 2 * 60_000 });
  }

  it('holds the stream while unbound and records when the hold started', async () => {
    const { snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await otelOnlyEvidenceSession();

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toMatchObject({ reduction: 'unbound' });
    expect((await readStatus(SESSION))?.unboundSince).toBeGreaterThan(0);
  });

  it('settles off (sent as on main) past the hold window when nothing opted in', async () => {
    const { snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await otelOnlyEvidenceSession();
    await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    await ageUnboundHold();

    const snapshot = await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    expect(snapshot).toMatchObject({ records: ['{"resourceLogs":[]}'] });
    expect(snapshot?.reduction).toBeUndefined();
    const status = await readStatus(SESSION);
    expect(status).toMatchObject({ reductionSettled: true });
    expect(status?.reduction).toBeUndefined();
    expect(status?.unboundSince).toBeUndefined();
  });

  it('settles on past the hold window when a project opted in', async () => {
    const { snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    const { addOptedInProject } = await import('@/utils/analytics-reduction-setting.js');
    await addOptedInProject(join(home, 'some-project'));
    await otelOnlyEvidenceSession();
    await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    await ageUnboundHold();

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toMatchObject({ reduction: 'on' });
    expect(await readStatus(SESSION)).toMatchObject({ reduction: true, reductionSettled: true });
  });

  it('settles on past the hold window when global reduction is on', async () => {
    const { snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await writeFile(join(home, 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
    await otelOnlyEvidenceSession();
    await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    await ageUnboundHold();

    expect(await snapshotPendingNdjsonRecords(SESSION, 'logsJson')).toMatchObject({ reduction: 'on' });
  });

  it('settling on rewrites the stored tail, and the snapshot is read again from the rewritten file', async () => {
    const { snapshotPendingNdjsonRecords } = await import('../spool-io.js');
    await writeFile(join(home, 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
    await otelOnlyEvidenceSession();
    await writeFile(file('otel_logs.ndjson'), nativeLine);
    await snapshotPendingNdjsonRecords(SESSION, 'logsJson');
    await ageUnboundHold();

    const snapshot = await snapshotPendingNdjsonRecords(SESSION, 'logsJson');

    const stored = await readFile(file('otel_logs.ndjson'), 'utf-8');
    expect(stored).toContain('review');
    expect(stored).not.toContain(COMMAND);
    expect(snapshot?.records.join('\n')).toContain('review');
    expect(snapshot?.records.join('\n')).not.toContain(COMMAND);
    expect(snapshot!.cursor + snapshot!.byteLength).toBe(Buffer.byteLength(stored));
  });

  it('holdOrSettleReductionLocked: unbound while the hold lasts, then settled fail-closed (EPMCDME-19108)', async () => {
    const { holdOrSettleReductionLocked } = await import('../spool-io.js');
    const { createStatus, readStatus } = await import('../session-status.js');
    const status = createStatus();
    const now = Date.now();

    expect(await holdOrSettleReductionLocked(SESSION, status, now)).toBe('unbound');
    expect((await readStatus(SESSION))?.unboundSince).toBe(now);
    expect(await holdOrSettleReductionLocked(SESSION, status, now + 30_000)).toBe('unbound');
    expect(await holdOrSettleReductionLocked(SESSION, status, now + 2 * 60_000)).toBe('off');
    expect(await readStatus(SESSION)).toMatchObject({ reductionSettled: true });
  });
});

describe('appendSpool — the reduction decision without a project (local mode, EPMCDME-19108)', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-spool-local-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  const stampedLine = (): string =>
    JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, analytics_reduction: true }) }) + '\n';

  it('a stamped hooks append with no project names binds reduction, marks the hooks scanned and binds no project', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');

    await appendSpool(SESSION, 'hooks', stampedLine(), undefined, { reduced: true });

    const status = await readStatus(SESSION);
    expect(status?.reduction).toBe(true);
    expect(status?.reductionScanned).toBe(true);
    expect(status?.project).toBeUndefined();
    expect(status?.projectScanned).toBeUndefined();
  });

  it('an unstamped hooks append with no project names marks the hooks scanned, reduction off', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');

    await appendSpool(SESSION, 'hooks', hookLine(), undefined, { reduced: false });

    const status = await readStatus(SESSION);
    expect(status?.reduction).toBeUndefined();
    expect(status?.reductionScanned).toBe(true);
  });

  it('a stamped append with no project names reduces native data stored raw while the decision was off', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { appendNativeTelemetry } = await import('../native-telemetry.js');
    await appendSpool(SESSION, 'hooks', hookLine(), undefined, { reduced: false });
    expect(await appendNativeTelemetry(SESSION, 'logsJson', nativeLine)).toBe('stored');
    expect(await readFile(file('otel_logs.ndjson'), 'utf-8')).toContain(COMMAND);

    await appendSpool(SESSION, 'hooks', stampedLine(), undefined, { reduced: true });

    const stored = await readFile(file('otel_logs.ndjson'), 'utf-8');
    expect(stored).toContain('review');
    expect(stored).not.toContain(COMMAND);
  });

  it('a stamped hooks file left without a decision in the status is rescanned by the next local append', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await writeFile(file('hooks.ndjson'), stampedLine());

    await appendSpool(SESSION, 'hooks', hookLine(), undefined, {});

    const status = await readStatus(SESSION);
    expect(status?.reduction).toBe(true);
    expect(status?.reductionScanned).toBe(true);
  });

  it('a hooks file that cannot be read is appended to all the same, its rescan left for a later append', async () => {
    const { appendSpool } = await import('../spool-io.js');
    const { readStatus } = await import('../session-status.js');
    await writeFile(file('hooks.ndjson'), stampedLine());
    state.unreadable = file('hooks.ndjson');
    try {
      expect(await appendSpool(SESSION, 'hooks', hookLine(), undefined, { reduced: false })).toBe(true);
    } finally {
      state.unreadable = '';
    }

    expect((await readStatus(SESSION))?.reductionScanned).toBeUndefined();
    await appendSpool(SESSION, 'hooks', hookLine(), undefined, { reduced: false });
    expect(await readStatus(SESSION)).toMatchObject({ reduction: true, reductionScanned: true });
  });

  it('keeps reductionScanned across a restart', async () => {
    const { appendSpool } = await import('../spool-io.js');
    await appendSpool(SESSION, 'hooks', hookLine(), undefined, {});

    vi.resetModules();
    const { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.reductionScanned).toBe(true);
  });
});
