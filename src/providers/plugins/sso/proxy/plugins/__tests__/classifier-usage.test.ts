/**
 * Held safety-check usage and the rows it writes, against a temporary spool.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const warn = vi.fn();
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } }));

const SEG = 'seg-own';
let base = '';
let home = '';

const usage = (id: string, extra: Record<string, unknown> = {}) => ({
  messageId: id,
  model: 'claude-sonnet-4-6',
  stopReason: '',
  usage: {
    input_tokens: 107,
    output_tokens: 7,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 40,
    cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 36 },
  },
  ...extra,
});

const stamped = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'agent.tool.end',
  session_id: 's1',
  schema_version: 3,
  platform: 'claude-code',
  user_email: 'a@example.com',
  codemie_project_name: 'Proj',
  cwd: 'work/proj', // as a hook writes it: the last two segments, not a path
  timestamp: '2026-12-17T10:00:00.000Z',
  ...extra,
});

async function seedHook(sessionId: string, event: Record<string, unknown>, segment: string | null = SEG): Promise<void> {
  const { appendSpool } = await import('../otlp-spool/spool-io.js');
  const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
  const line = `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ ...event, session_id: sessionId }) })}\n`;
  const write = (): Promise<boolean> => appendSpool(sessionId, 'hooks', line);
  await (segment ? withSpoolSegment(segment, write) : write());
}

async function records(sessionId: string, segment: string | null = SEG): Promise<Record<string, unknown>[]> {
  const { listHookRecords } = await import('../otlp-spool/copilot-usage-spool.js');
  const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
  const read = (): Promise<Record<string, unknown>[]> => listHookRecords(sessionId);
  return segment ? withSpoolSegment(segment, read) : read();
}

const rowsOf = async (sessionId: string, segment: string | null = SEG) =>
  (await records(sessionId, segment)).filter((r) => r['is_classifier_call'] === true);

async function makeStore(segment: string | null = SEG) {
  const { createClassifierUsageStore } = await import('../otlp-spool/classifier-usage.js');
  return createClassifierUsageStore({ ownSegment: () => segment ?? undefined });
}

describe('classifier usage store', () => {
  beforeEach(async () => {
    vi.resetModules();
    warn.mockClear();
    base = await mkdtemp(join(tmpdir(), 'cls-spool-'));
    home = await mkdtemp(join(tmpdir(), 'cls-home-'));
    vi.stubEnv('CODEMIE_HOME', home);
    vi.spyOn(process, 'cwd').mockReturnValue(home); // the launch folder: no project config, so nothing is opted in
    const { useSpoolRoot } = await import('../otlp-spool/spool-paths.js');
    useSpoolRoot(base);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it('writes nothing before a stamped hook line is spooled, then one row in the own segment', async () => {
    const store = await makeStore();
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toEqual([]);

    await seedHook('s1', stamped({ platform: '' })); // not stamped
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toEqual([]);

    await seedHook('s1', stamped());
    await store.flush(['s1']);
    const [row] = await rowsOf('s1');
    expect(row).toMatchObject({
      type: 'agent.usage.request',
      is_classifier_call: true,
      message_id: 'msg_1',
      event_id: 'agent.usage.request:s1:classifier:msg_1',
      input_tokens: 107,
      output_tokens: 7,
      cache_read_tokens: 5,
      cache_creation_5m_tokens: 4,
      cache_creation_1h_tokens: 36,
      stop_reason: 'end_turn',
      agent_id: '',
      timestamp: '2026-12-17T10:00:05.000Z',
      user_email: 'a@example.com',
      platform: 'claude-code',
      codemie_project_name: 'Proj',
      cwd: 'work/proj',
      schema_version: 3,
      model: 'claude-sonnet-4-6',
      model_raw: 'claude-sonnet-4-6',
    });
  });

  it('takes the common fields from the newest stamped line', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped({ cwd: '/old' }));
    await seedHook('s1', stamped({ cwd: '/new' }));
    await seedHook('s1', { type: 'agent.tool.end' });
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    expect((await rowsOf('s1'))[0]).toMatchObject({ cwd: '/new' });
  });

  it('writes only into the own segment, never the spool root, and leaves ids it does not hold alone', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped(), null);
    await seedHook('s2', stamped(), SEG);
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1', 's2']);
    expect(await rowsOf('s1', null)).toEqual([]);
    expect(await rowsOf('s2')).toEqual([]);

    const none = await makeStore(null);
    none.hold('s2', usage('msg_2'), '2026-12-17T10:00:05.000Z');
    await none.flush(['s2']);
    expect(await rowsOf('s2')).toEqual([]);
  });

  it('uses the backend model as model and the body model as model_raw', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1', { backendModel: 'bedrock/eu.anthropic.claude-sonnet-4-6' }), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    expect((await rowsOf('s1'))[0]).toMatchObject({ model: 'bedrock/eu.anthropic.claude-sonnet-4-6', model_raw: 'claude-sonnet-4-6' });
  });

  it('reduces the row of a reduced session but keeps its ids, marker and counts', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped({ analytics_reduction: true }));
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    const [row] = await rowsOf('s1');
    expect(row).toMatchObject({
      event_id: 'agent.usage.request:s1:classifier:msg_1',
      message_id: 'msg_1',
      is_classifier_call: true,
      input_tokens: 107,
      analytics_reduction: true,
    });
    expect(String(row['user_email'])).toContain('REDACTED');
  });

  /** A project folder with reduction on in its own config, as `git pull` can bring it. */
  async function reducedProject(name: string): Promise<string> {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const project = join(home, name);
    await mkdir(join(project, '.codemie'), { recursive: true });
    await writeFile(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, analytics: { promptReduction: true } }));
    return project;
  }

  it('reduces the row when the launch folder has the setting on, although the line it copies was written before', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(await reducedProject('b'));
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    const [row] = await rowsOf('s1');
    expect(row).toMatchObject({ analytics_reduction: true });
    expect(String(row['user_email'])).toContain('REDACTED');
    // Marked as a hook marks it: every later hook of the session reduces too.
    const { isReducedSession } = await import('@/agents/core/reduced-session.js');
    expect(await isReducedSession('claude-code-otlp', 's1')).toBe(true);
  });

  it('reduces the row when only the spool status of the session says it is reduced', async () => {
    const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
    const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    const store = await makeStore();
    await seedHook('s1', stamped()); // no stamp, no mark, setting off
    await withSpoolSegment(SEG, () => writeStatus('s1', { ...createStatus(), reduction: true }));
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    const [row] = await rowsOf('s1');
    expect(row).toMatchObject({ analytics_reduction: true });
    expect(String(row['user_email'])).toContain('REDACTED');
  });

  it('neither reduces nor marks a session because another project on the machine opted in', async () => {
    const { addOptedInProject } = await import('@/utils/analytics-reduction-setting.js');
    const { isReducedSession } = await import('@/agents/core/reduced-session.js');
    await addOptedInProject(await reducedProject('a'));
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    expect((await rowsOf('s1'))[0]).toMatchObject({ user_email: 'a@example.com' });
    expect(await isReducedSession('claude-code-otlp', 's1')).toBe(false);
  });

  it('reduces the row of a session an earlier hook marked, with no status and only the copy kept in memory', async () => {
    const { markReducedSession } = await import('@/agents/core/reduced-session.js');
    const { rm } = await import('node:fs/promises');
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']); // the copy of the line is kept, the row is unreduced
    expect(String((await rowsOf('s1'))[0]['user_email'])).not.toContain('REDACTED');
    await rm(join(base, SEG), { recursive: true, force: true }); // the sweep deletes the session's files and status
    await markReducedSession('claude-code-otlp', 's1');
    store.hold('s1', usage('msg_2'), '2026-12-17T10:09:00.000Z');
    await store.flush(['s1']);
    const rows = await rowsOf('s1');
    expect(String(rows.find((r) => r['message_id'] === 'msg_2')?.['user_email'])).toContain('REDACTED');
  });

  it('keeps the branch of the hook line, which the synthetic line does not carry', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped({ git_branch: 'feat/EPMCDME-1-x' }));
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    await store.flush(['s1']);
    expect((await rowsOf('s1'))[0]).toMatchObject({ git_branch: 'feat/EPMCDME-1-x' });
  });

  it('writes the same message once across a repeated hold and overlapping flushes', async () => {
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    store.hold('s1', usage('msg_1'), '2026-12-17T10:09:00.000Z');
    await Promise.all([store.flush(['s1']), store.flush(['s1'])]);
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toHaveLength(1);
  });

  it('keeps the rows when the append fails and writes them on the next flush', async () => {
    const spoolIo = await import('../otlp-spool/spool-io.js');
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    const spy = vi.spyOn(spoolIo, 'appendSpool').mockRejectedValueOnce(new Error('disk full'));
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toEqual([]);
    spy.mockRestore();
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toHaveLength(1);
  });

  it('keeps accepted rows of a failed append, although the overall cap filled up meanwhile', async () => {
    const { MAX_HELD_PER_SESSION, MAX_HELD_TOTAL } = await import('../otlp-spool/classifier-usage.js');
    const spoolIo = await import('../otlp-spool/spool-io.js');
    const store = await makeStore();
    await seedHook('s1', stamped());
    store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
    const spy = vi.spyOn(spoolIo, 'appendSpool').mockImplementationOnce(async () => {
      for (let i = 0; i < MAX_HELD_TOTAL; i++) store.hold(`other-${Math.floor(i / MAX_HELD_PER_SESSION)}`, usage(`msg_o${i}`), '2026-12-17T10:00:05.000Z');
      throw new Error('disk full');
    });
    await store.flush(['s1']);
    spy.mockRestore();
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toHaveLength(1);
  });

  it('drops and logs past the per-session and overall caps', async () => {
    const { MAX_HELD_PER_SESSION, MAX_HELD_TOTAL } = await import('../otlp-spool/classifier-usage.js');
    const store = await makeStore();
    await seedHook('s1', stamped());
    for (let i = 0; i < MAX_HELD_PER_SESSION + 1; i++) store.hold('s1', usage(`msg_${i}`), '2026-12-17T10:00:05.000Z');
    expect(warn).toHaveBeenCalledTimes(1);
    await store.flush(['s1']);
    expect(await rowsOf('s1')).toHaveLength(MAX_HELD_PER_SESSION);

    warn.mockClear();
    const other = await makeStore();
    for (let s = 0; s * MAX_HELD_PER_SESSION < MAX_HELD_TOTAL; s++) {
      for (let i = 0; i < MAX_HELD_PER_SESSION; i++) other.hold(`t${s}`, usage(`m${i}`), '2026-12-17T10:00:05.000Z');
    }
    expect(warn).not.toHaveBeenCalled();
    other.hold('extra', usage('m'), '2026-12-17T10:00:05.000Z');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe('discard', () => {
    const reasonOf = (): unknown => JSON.stringify(warn.mock.calls.at(-1));

    it('logs no_hook_events when no stamped line was spooled', async () => {
      const store = await makeStore();
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      expect(reasonOf()).toContain('no_hook_events');
    });

    it('logs session_destination_differs when the session keeps a first destination of another segment', async () => {
      const { claimSessionDestination } = await import('../otlp-spool/session-destination.js');
      await claimSessionDestination('s1', { project: 'Other', environmentUrl: 'https://other.example.com', owner: 'b@example.com' });
      const store = await makeStore();
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      expect(reasonOf()).toContain('session_destination_differs');
    });

    it('scans every held session within one budget and logs the rest as stop_scan_timeout', async () => {
      const replay = await import('../otlp-spool/owner-pending-replay.js');
      vi.spyOn(replay, 'hasHeldOwnerBatch').mockImplementation(() => new Promise(() => undefined));
      const store = await makeStore();
      for (const id of ['a1', 'a2', 'a3']) store.hold(id, usage(`msg_${id}`), '2026-12-17T10:00:05.000Z');
      const started = Date.now();
      await store.discard();
      expect(Date.now() - started).toBeLessThan(3500);
      expect(JSON.stringify(warn.mock.calls)).toContain('stop_scan_timeout');
    }, 10_000);

    it('logs stop_scan_timeout when the budget runs out while the hooks file is being read', async () => {
      const spoolRecords = await import('../otlp-spool/copilot-usage-spool.js');
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      const spy = vi.spyOn(spoolRecords, 'readHookRecordsLocked').mockImplementation(() => new Promise(() => undefined));
      await store.discard();
      spy.mockRestore();
      expect(reasonOf()).toContain('stop_scan_timeout');
    }, 20_000);

    it('logs no_forwarding_login when the line is spooled but nothing was written', async () => {
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      expect(reasonOf()).toContain('no_forwarding_login');
    });

    it('logs stop_cut_short when a forwarding login existed but the stop ended before the row was written', async () => {
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.noteForwardingLogin();
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      expect(reasonOf()).toContain('stop_cut_short');
    });

    it('logs write_failed after a failed append', async () => {
      const spoolIo = await import('../otlp-spool/spool-io.js');
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      const spy = vi.spyOn(spoolIo, 'appendSpool').mockRejectedValueOnce(new Error('disk full'));
      await store.flush(['s1']);
      spy.mockRestore();
      await store.discard();
      expect(reasonOf()).toContain('write_failed');
    });

    it('logs hook_events_held when a hook batch waits for its owner', async () => {
      const { pendingOwnerDir } = await import('@/agents/core/evidence/owner-pending.js');
      const { mkdir, writeFile } = await import('node:fs/promises');
      const dir = join(pendingOwnerDir(), 'fp1');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, '1.json'), JSON.stringify({ v: 1, session_id: 's1', events: [] }));
      const store = await makeStore();
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      expect(reasonOf()).toContain('hook_events_held');
    });

    it('logs a row that arrives after it as arrived_after_stop and does not hold it', async () => {
      const store = await makeStore();
      await seedHook('s1', stamped());
      await store.discard();
      store.hold('s1', usage('msg_late'), '2026-12-17T10:00:05.000Z');
      expect(reasonOf()).toContain('arrived_after_stop');
      await store.flush(['s1']);
      expect(await rowsOf('s1')).toEqual([]);
    });

    it('waits for a running write, so that the row of one that fails is logged', async () => {
      const spoolIo = await import('../otlp-spool/spool-io.js');
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      let started = (): void => undefined;
      const appending = new Promise<void>((resolve) => { started = resolve; });
      const spy = vi.spyOn(spoolIo, 'appendSpool').mockImplementationOnce(async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error('disk full');
      });
      const flushing = store.flush(['s1']);
      await appending;
      await store.discard();
      await flushing;
      spy.mockRestore();
      expect(reasonOf()).toContain('write_failed');
    });

    it.each([
      ['', false],
      [', also with a write already waiting for that lock', true],
    ])('names the true reason while a send holds the session lock%s', async (_name, withWaitingWrite) => {
      const { withSessionLock } = await import('../otlp-spool/session-lock.js');
      const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
      const store = await makeStore();
      await seedHook('s1', stamped());
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      store.noteForwardingLogin();
      let release = (): void => undefined;
      let locked = (): void => undefined;
      const isLocked = new Promise<void>((resolve) => { locked = resolve; });
      const sending = withSpoolSegment(SEG, () => withSessionLock('s1', () => new Promise<void>((resolve) => { release = resolve; locked(); })));
      await isLocked;
      const flushing = withWaitingWrite ? store.flush(['s1']) : Promise.resolve();
      const started = Date.now();
      await store.discard();
      expect(Date.now() - started).toBeLessThan(3500);
      expect(reasonOf()).toContain('stop_cut_short');
      release();
      await Promise.all([sending, flushing]);
    }, 20_000);

    it('drops what it logged', async () => {
      const store = await makeStore();
      store.hold('s1', usage('msg_1'), '2026-12-17T10:00:05.000Z');
      await store.discard();
      warn.mockClear();
      await store.discard();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('settle waits for tracked work', async () => {
    const store = await makeStore();
    let done = false;
    store.track(new Promise<void>((resolve) => setTimeout(() => { done = true; resolve(); }, 20)));
    await store.settle();
    expect(done).toBe(true);
  });
});
