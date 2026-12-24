/**
 * Tick processor invariant: OTEL-only sessions are never forwarded.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ root: '' }));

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

vi.mock('../forwarder.js', () => ({ forwardSession: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: vi.fn().mockResolvedValue(null) }));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: vi.fn().mockReturnValue(false) }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'http://localhost' } }, 'http://localhost');
const SESSION = 'sess-1';

async function seed(files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(state.root, name), content);
  }
}

/** Pin the one-time epoch: an epoch in the future makes every seeded session pre-upgrade (legacy). */
async function epochAt(created: number): Promise<void> {
  await writeFile(join(state.root, 'epoch.json'), JSON.stringify({ v: 1, created }));
}

async function readStatusRaw(): Promise<{ cursors: Record<string, number>; waitTicks: number }> {
  const { readStatus } = await import('../session-status.js');
  const status = await readStatus(SESSION);
  if (!status) throw new Error('status missing');
  return status;
}

describe('processSessionTick (OTEL-only invariant)', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-tick-'));
    await mkdir(state.root, { recursive: true });
    await epochAt(Date.now() + 3_600_000); // these sessions predate the upgrade: legacy OTEL-only path
    delete process.env.OTLP_SEND_MAX_ATTEMPTS;
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await rm(state.root, { recursive: true, force: true });
  });

  async function limit(): Promise<number> {
    const { hooksOnlyWaitTicks } = await import('../spool-config.js');
    return hooksOnlyWaitTicks();
  }

  it('skips an OTEL-only session past the wait limit: cursors reach file sizes and nothing is forwarded', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde', [`${SESSION}.otel_traces.bin`]: 'xyz' });
    await writeStatus(SESSION, { ...createStatus(), waitTicks: await limit() });

    await expect(
      Promise.race([
        processSessionTick(SESSION, credentials),
        new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock')), 2000)),
      ])
    ).resolves.toBeUndefined();

    const status = await readStatusRaw();
    expect(status.cursors).toEqual({
      hooks: 0, logs: 5, metrics: 0, traces: 3, logsJson: 0, metricsJson: 0, tracesJson: 0,
    });
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('also drains a JSON OTEL stream cursor past the wait limit', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    const jsonRecord = `${JSON.stringify({ a: 1 })}\n`;
    await seed({ [`${SESSION}.otel_logs.ndjson`]: jsonRecord });
    await writeStatus(SESSION, { ...createStatus(), waitTicks: await limit() });

    await processSessionTick(SESSION, credentials);

    const status = await readStatusRaw();
    expect(status.cursors.logsJson).toBe(Buffer.byteLength(jsonRecord));
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('does not rewrite the status when the session is already drained', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
    const status = createStatus();
    status.cursors.logs = 5;
    status.waitTicks = await limit();
    await writeStatus(SESSION, status);
    const before = await stat(join(state.root, `${SESSION}.status`));
    await new Promise((resolve) => setTimeout(resolve, 20));

    await processSessionTick(SESSION, credentials);

    const after = await stat(join(state.root, `${SESSION}.status`));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('increments waitTicks and keeps the data below the wait limit', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
    await writeStatus(SESSION, { ...createStatus(), waitTicks: 0 });

    await processSessionTick(SESSION, credentials);

    const status = await readStatusRaw();
    expect(status.waitTicks).toBe(1);
    expect(status.cursors.logs).toBe(0);
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('still forwards when hooks and OTEL are both present', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde', [`${SESSION}.hooks.ndjson`]: '{}\n' });
    await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });

    await processSessionTick(SESSION, credentials);

    expect(forwardSession).toHaveBeenCalledWith(SESSION, false, credentials, undefined, expect.anything(), expect.anything());
  });
});

describe('processSessionTick (project gate)', () => {
  const fetchMock = vi.fn();
  const hookLine = (project?: string, agentName = 'claude-code-otlp'): string => {
    const event: Record<string, unknown> = { type: 'agent.tool.end', session_id: SESSION };
    if (project !== undefined) event['codemie_project_name'] = project;
    return JSON.stringify({ agentName, hookEvent: JSON.stringify(event) }) + '\n';
  };

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-tick-gate-'));
    await epochAt(Date.now() + 3_600_000); // pre-upgrade sessions: today's project-gate behaviour
    delete process.env.OTLP_SEND_MAX_ATTEMPTS;
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'false';
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    delete process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await rm(state.root, { recursive: true, force: true });
  });

  async function tickWith(files: Record<string, string>, legacy = true): Promise<void> {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed(files);
    await writeStatus(SESSION, legacy ? createStatus() : { ...createStatus(), projectScanned: true });
    await processSessionTick(SESSION, credentials);
  }

  async function expectNothingSent(): Promise<void> {
    const { forwardSession } = await import('../forwarder.js');
    expect(forwardSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  }

  it('discards an unbound hooks-only session at the tick, without a wait tick', async () => {
    const hooks = hookLine('') + hookLine();
    await tickWith({ [`${SESSION}.hooks.ndjson`]: hooks });

    const status = await readStatusRaw();
    expect(status.cursors.hooks).toBe(Buffer.byteLength(hooks));
    expect(status.waitTicks).toBe(0);
    await expectNothingSent();
  });

  it('records a conflict from a legacy status and discards the backlog', async () => {
    const hooks = hookLine('A') + hookLine('B');
    await tickWith({ [`${SESSION}.hooks.ndjson`]: hooks, [`${SESSION}.otel_logs.bin`]: 'abc' });

    const { readStatus } = await import('../session-status.js');
    const status = await readStatus(SESSION);
    expect(status?.projectConflict).toEqual(['A', 'B']);
    expect(status?.cursors).toEqual({
      hooks: Buffer.byteLength(hooks), logs: 3, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0,
    });
    expect(status?.waitTicks).toBe(0);
    expect(status?.lastLoss).toMatchObject({
      reason: 'project_conflict_discard',
      stream: 'hooks',
      bytes: Buffer.byteLength(hooks) + 3,
    });
    await expectNothingSent();
  });

  it('binds a single legacy project, discards nothing and takes the normal wait path', async () => {
    await tickWith({ [`${SESSION}.hooks.ndjson`]: hookLine('A') });

    const { readStatus } = await import('../session-status.js');
    const status = await readStatus(SESSION);
    expect(status).toMatchObject({ project: 'A', projectScanned: true, waitTicks: 1 });
    expect(status?.cursors.hooks).toBe(0);
    await expectNothingSent();
  });

  it('leaves an OTEL-only session to the existing wait path', async () => {
    await tickWith({ [`${SESSION}.otel_logs.bin`]: 'abcde' });

    const status = await readStatusRaw();
    expect(status.waitTicks).toBe(1);
    expect(status.cursors.logs).toBe(0);
    await expectNothingSent();
  });

  it('still forwards a bound session once the flag allows it and the wait ticks are used up', async () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A') });
    await writeStatus(SESSION, {
      ...createStatus(),
      project: 'A',
      projectScanned: true,
      waitTicks: await (async () => (await import('../spool-config.js')).hooksOnlyWaitTicks())(),
    });

    await processSessionTick(SESSION, credentials);

    expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
  });

  it('the final flush forwards an ended bound hooks-only session at once; an open one keeps waiting', async () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processSessionTick } = await import('../tick-processor.js');
    const bound = { ...createStatus(), project: 'A', projectScanned: true };

    await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A') });
    await writeStatus(SESSION, bound);
    await processSessionTick(SESSION, credentials, { final: true });
    expect(forwardSession).not.toHaveBeenCalled();
    expect((await readStatusRaw()).waitTicks).toBe(1);

    const end = JSON.stringify({ agentName: 'x', hookEvent: JSON.stringify({ type: 'agent.session.end', session_id: SESSION, codemie_project_name: 'A' }) }) + '\n';
    await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A') + end });
    await writeStatus(SESSION, bound);
    await processSessionTick(SESSION, credentials);
    expect(forwardSession).not.toHaveBeenCalled();

    await processSessionTick(SESSION, credentials, { final: true });
    expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
  });

  describe('hooks-only forward when OTEL is not expected', () => {
    async function tickBound(hooks: string, flag = 'true'): Promise<void> {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = flag;
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { processSessionTick } = await import('../tick-processor.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hooks });
      await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });
      await processSessionTick(SESSION, credentials);
    }

    beforeEach(() => {
      vi.resetModules(); // drops the per-session OTEL-expected cache between tests
    });

    afterEach(() => {
      delete process.env.OTLP_SEND_INTERVAL_MINUTES;
    });

    it.each([undefined, '0.25'])('forwards a copilot-cli-otlp hooks-only session on the first tick (interval %s)', async (interval) => {
      if (interval) process.env.OTLP_SEND_INTERVAL_MINUTES = interval;
      const { forwardSession } = await import('../forwarder.js');
      await tickBound(hookLine('A', 'copilot-cli-otlp'));

      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
      expect((await readStatusRaw()).waitTicks).toBe(0);
    });

    it('forwards a Cowork-style line (claude-code-otlp, otel:false) on the first tick', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const event = JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'A' });
      await tickBound(JSON.stringify({ agentName: 'claude-code-otlp', otel: false, hookEvent: event }) + '\n');

      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
    });

    it('sends hooks and OTEL together for claude-code-otlp when OTEL arrives within the wait', async () => {
      const { forwardSession } = await import('../forwarder.js');
      await tickBound(hookLine('A', 'claude-code-otlp'));
      expect(forwardSession).not.toHaveBeenCalled();

      await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
      const { processSessionTick } = await import('../tick-processor.js');
      await processSessionTick(SESSION, credentials);
      expect(forwardSession).toHaveBeenCalledWith(SESSION, false, credentials, undefined, expect.anything(), expect.anything());
    });

    it('never forwards an OTEL-only session, whatever the hooks expectation', async () => {
      const { forwardSession } = await import('../forwarder.js');
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { processSessionTick } = await import('../tick-processor.js');
      const { hooksOnlyWaitTicks } = await import('../spool-config.js');
      await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
      await writeStatus(SESSION, { ...createStatus(), waitTicks: hooksOnlyWaitTicks() });
      await processSessionTick(SESSION, credentials);
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('the final flush forwards an ended hooks-only non-OTEL session', async () => {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
      const { forwardSession } = await import('../forwarder.js');
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { processSessionTick } = await import('../tick-processor.js');
      const end = JSON.stringify({ agentName: 'copilot-cli-otlp', hookEvent: JSON.stringify({ type: 'agent.session.end', session_id: SESSION, codemie_project_name: 'A' }) }) + '\n';
      await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A', 'copilot-cli-otlp') + end });
      await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });
      await processSessionTick(SESSION, credentials, { final: true });
      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
    });

    it('the final flush forwards a not-ended hooks-only non-OTEL session at once (no end event needed)', async () => {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
      const { forwardSession } = await import('../forwarder.js');
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { processSessionTick } = await import('../tick-processor.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A', 'copilot-cli-otlp') });
      await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });
      await processSessionTick(SESSION, credentials, { final: true });
      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
      expect((await readStatusRaw()).waitTicks).toBe(0);
    });

    // The forwarder is mocked in this file, so no request is made: this checks the gate only. The real send path
    // (a 5xx from the API, its backoff, the retry) is run for a Copilot session in copilot-session-end-delivery.test.ts.
    it('AC6 (gate): after a failed send the gate hands the range to the forwarder again and spends no wait tick', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const { noteDeliveryFailure } = await import('../delivery-state.js');
      const { deliveryBackoffMs } = await import('../spool-config.js');
      const { processSessionTick } = await import('../tick-processor.js');
      await tickBound(hookLine('A', 'copilot-cli-otlp'));
      expect(forwardSession).toHaveBeenCalledTimes(1);

      const size = (await stat(join(state.root, `${SESSION}.hooks.ndjson`))).size;
      const now = Date.now();
      await noteDeliveryFailure(SESSION, 'hooks', { reason: 'destination_unavailable', detail: 'http_503' }, { cursor: 0, end: size }, now);
      const status = await (await import('../session-status.js')).readStatus(SESSION);
      expect(status?.delivery?.hooks?.nextAt).toBe(now + deliveryBackoffMs(1));

      await processSessionTick(SESSION, credentials);
      // The gate keeps handing the range to the forwarder, which owns the backoff; no wait tick is spent.
      expect(forwardSession).toHaveBeenCalledTimes(2);
      expect((await readStatusRaw()).waitTicks).toBe(0);
    });

    it('a late claude-code-otlp line makes the next batch wait (accepted mixed-session split)', async () => {
      const { forwardSession } = await import('../forwarder.js');
      await tickBound(hookLine('A', 'copilot-cli-otlp'));
      expect(forwardSession).toHaveBeenCalledTimes(1);

      await seed({ [`${SESSION}.hooks.ndjson`]: hookLine('A', 'copilot-cli-otlp') + hookLine('A', 'claude-code-otlp') });
      const { processSessionTick } = await import('../tick-processor.js');
      await processSessionTick(SESSION, credentials);
      expect(forwardSession).toHaveBeenCalledTimes(1);
    });

    it('makes a claude-code-otlp hooks-only session wait', async () => {
      const { forwardSession } = await import('../forwarder.js');
      await tickBound(hookLine('A', 'claude-code-otlp'));

      expect(forwardSession).not.toHaveBeenCalled();
      expect((await readStatusRaw()).waitTicks).toBe(1);
    });

    it('lets OTLP_ALLOW_HOOKS_ONLY_FORWARD=false block both agents', async () => {
      const { forwardSession } = await import('../forwarder.js');
      await tickBound(hookLine('A', 'copilot-cli-otlp'), 'false');
      expect(forwardSession).not.toHaveBeenCalled();
      expect((await readStatusRaw()).waitTicks).toBe(1);
    });
  });

  it('does not rewrite the status of an already discarded conflicted session', async () => {
    const hooks = hookLine('A') + hookLine('B');
    await tickWith({ [`${SESSION}.hooks.ndjson`]: hooks });
    const { readStatus } = await import('../session-status.js');
    const lossBefore = (await readStatus(SESSION))?.lastLoss;
    expect(lossBefore?.reason).toBe('project_conflict_discard');
    const before = await stat(join(state.root, `${SESSION}.status`));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const { processSessionTick } = await import('../tick-processor.js');
    await processSessionTick(SESSION, credentials);

    const after = await stat(join(state.root, `${SESSION}.status`));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect((await readStatus(SESSION))?.lastLoss).toEqual(lossBefore); // a zero-byte repeat leaves it alone
  });

  describe('hooks seal', () => {
    const aLine = hookLine('A');
    const hooks = aLine + hookLine('B');
    const sealedStatus = async (hooksEnd: number): Promise<void> => {
      const { writeStatus, createStatus } = await import('../session-status.js');
      await writeStatus(SESSION, {
        ...createStatus(),
        project: 'A',
        projectConflict: ['A', 'B'],
        projectSeal: { v: 1, project: 'A', hooksEnd },
        projectScanned: true,
      });
    };

    it('flushes the sealed prefix hooks-only at once, with no wait tick, and discards OTLP', async () => {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
      const { forwardSession } = await import('../forwarder.js');
      const { processSessionTick } = await import('../tick-processor.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hooks, [`${SESSION}.otel_logs.bin`]: 'abc' });
      await sealedStatus(Buffer.byteLength(aLine));

      await processSessionTick(SESSION, credentials);

      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, credentials, undefined, expect.anything(), expect.anything());
      const status = await readStatusRaw();
      expect(status.waitTicks).toBe(0);
      expect(status.cursors).toEqual({
        hooks: 0, logs: 3, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0,
      });
    });

    it('with OTLP_ALLOW_HOOKS_ONLY_FORWARD=false discards the sealed session entirely and forwards nothing', async () => {
      const { processSessionTick } = await import('../tick-processor.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hooks, [`${SESSION}.otel_logs.bin`]: 'abc' });
      await sealedStatus(Buffer.byteLength(aLine));

      await processSessionTick(SESSION, credentials);

      expect((await readStatusRaw()).cursors).toEqual({
        hooks: Buffer.byteLength(hooks), logs: 3, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0,
      });
      await expectNothingSent();
    });

    it('discards the rest of the hooks once the sealed prefix is acknowledged', async () => {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
      const { processSessionTick } = await import('../tick-processor.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hooks });
      await sealedStatus(Buffer.byteLength(aLine));
      const { advanceCursor } = await import('../session-status.js');
      await advanceCursor(SESSION, 'hooks', Buffer.byteLength(aLine));

      await processSessionTick(SESSION, credentials);

      expect((await readStatusRaw()).cursors.hooks).toBe(Buffer.byteLength(hooks));
      await expectNothingSent();
    });

    it.each([
      { name: 'bound', status: { project: 'A', projectScanned: true }, flag: 'true', hooks: aLine, otel: 'abc' },
      { name: 'conflict without a seal', status: { project: 'A', projectConflict: ['A', 'B'], projectScanned: true }, flag: 'true', hooks, otel: 'abc' },
      { name: 'sealed, flag on', status: { project: 'A', projectConflict: ['A', 'B'], projectSeal: { v: 1 as const, project: 'A', hooksEnd: Buffer.byteLength(aLine) }, projectScanned: true }, flag: 'true', hooks, otel: 'abc' },
      { name: 'sealed, flag off', status: { project: 'A', projectConflict: ['A', 'B'], projectSeal: { v: 1 as const, project: 'A', hooksEnd: Buffer.byteLength(aLine) }, projectScanned: true }, flag: 'false', hooks, otel: 'abc' },
      { name: 'unbound with hooks', status: { projectScanned: true }, flag: 'true', hooks: hookLine(''), otel: 'abc' },
    ])('tick and snapshots leave the same cursors: $name', async ({ status, flag, hooks: hooksText, otel }) => {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = flag;
      const { writeStatus, createStatus, readStatus } = await import('../session-status.js');
      const { processSessionTick } = await import('../tick-processor.js');
      const io = await import('../spool-io.js');
      const files = { [`${SESSION}.hooks.ndjson`]: hooksText, [`${SESSION}.otel_logs.bin`]: otel };

      await seed(files);
      await writeStatus(SESSION, { ...createStatus(), ...status });
      await processSessionTick(SESSION, credentials);
      const viaTick = (await readStatus(SESSION))?.cursors;

      await rm(join(state.root, `${SESSION}.status`));
      await seed(files);
      await writeStatus(SESSION, { ...createStatus(), ...status });
      await io.snapshotPendingHookRecords(SESSION);
      for (const stream of ['logs', 'metrics', 'traces'] as const) {
        await io.snapshotPendingBytes(SESSION, stream);
      }
      const viaSnapshots = (await readStatus(SESSION))?.cursors;

      expect(viaSnapshots).toEqual(viaTick);
    });
  });
});

describe('processSessionTick (evidence holds, stamp_pending, loss reasons)', () => {
  const API = 'https://analytics.example.com/code-assistant-api';
  const EMAIL = 'dev@example.com';
  const payload = Buffer.from(JSON.stringify({ email: EMAIL })).toString('base64url');
  // Fabricated token: header.payload.signature with an email claim only.
  const evidenceCreds = toSSOAuth({ type: 'cookie', record: { cookies: { codemie_access_token: `e30.${payload}.sig` }, apiUrl: API } }, API);
  const hookEnvelope = (project: string, mark: boolean): string =>
    JSON.stringify({
      agentName: 'claude-code-otlp',
      ...(mark ? { evidence_v: 1 } : {}),
      hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: project }),
    }) + '\n';
  let home = '';
  let savedHome: string | undefined;

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-tick-ev-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-tick-ev-home-'));
    savedHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    delete process.env.OTLP_SEND_MAX_ATTEMPTS;
    delete process.env.OTLP_HELD_RETENTION_MINUTES;
    await epochAt(Date.now() - 60_000); // upgraded a minute ago: every seeded session is new
    const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
    vi.mocked(readState).mockResolvedValue({ targetUrl: API } as never); // the analytics endpoint matches the credentials
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    vi.clearAllMocks();
    await rm(state.root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  async function identity(): Promise<{ key: string; api_identity: string; owner_hash: string }> {
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const { recordKey } = await import('@/agents/core/evidence/record-store.js');
    const api_identity = apiIdentity(API);
    const owner_hash = ownerHash(EMAIL);
    return { key: recordKey(api_identity, owner_hash, SESSION), api_identity, owner_hash };
  }

  async function evidenceCapable(): Promise<void> {
    const { refreshPolicy } = await import('../policy-cache.js');
    const { api_identity, owner_hash } = await identity();
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ organizations: [], version: 'v1' }), { status: 200 })) as unknown as typeof fetch;
    const policy = await refreshPolicy({ api_identity, owner_hash }, { routeBase: `${API}/v1/analytics/cli-analytics`, headers: { Cookie: 'fabricated' }, fetchImpl });
    expect(policy.capability).toBe('evidence');
  }

  async function stamp(project?: string, organization?: string): Promise<void> {
    const { createOrRead } = await import('@/agents/core/evidence/record-store.js');
    const { key, api_identity, owner_hash } = await identity();
    const result = await createOrRead(key, {
      session_id: SESSION,
      launch_mode: 'native',
      routed_via_codemie: false,
      routing_proof: 'proven',
      organization,
      project,
      project_source: project ? 'profile' : 'none',
      api_identity,
      owner_hash,
      collection_generation: 0, // recorded scope evidence without a funding claim: legacy wire, privacy continuity provable
    });
    expect(result.kind).toBe('created');
  }

  async function tick(): Promise<void> {
    const { processSessionTick } = await import('../tick-processor.js');
    await processSessionTick(SESSION, evidenceCreds);
  }

  async function current(): Promise<import('../session-status.js').SessionStatus> {
    const { readStatus } = await import('../session-status.js');
    const status = await readStatus(SESSION);
    if (!status) throw new Error('status missing');
    return status;
  }

  it('AC17: a new OTLP-only session without a record sends nothing (stamp_pending), then sends with evidence once the record appears', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    await evidenceCapable();
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
    await writeStatus(SESSION, createStatus());

    await tick();
    expect(forwardSession).not.toHaveBeenCalled();
    const held = await current();
    expect(held.holds?.session?.reason).toBe('stamp_pending');
    expect(held.cursors.logs).toBe(0);
    const since = held.holds?.session?.since;

    await tick(); // still pending: the first-hold time is kept
    expect((await current()).holds?.session?.since).toBe(since);
    expect(forwardSession).not.toHaveBeenCalled();

    await stamp('A');
    await tick();
    expect(forwardSession).toHaveBeenCalledWith(SESSION, false, evidenceCreds, expect.objectContaining({ class: 'unknown' }), expect.anything(), expect.anything());
    const sent = await current();
    expect(sent).toMatchObject({ sendMode: 'evidence', project: 'A' });
    expect(sent.holds).toBeUndefined();
  });

  it('AC7: a non-OTEL hooks-only session with an evidence hold sends nothing on the first tick, despite having no OTEL to wait for', async () => {
    vi.resetModules(); // the tests above cache this session id as OTEL-expected, which would keep the gate waiting anyway
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    try {
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { forwardSession } = await import('../forwarder.js');
      await evidenceCapable();
      const event = JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'A' });
      await seed({ [`${SESSION}.hooks.ndjson`]: JSON.stringify({ agentName: 'copilot-cli-otlp', evidence_v: 1, hookEvent: event }) + '\n' });
      await writeStatus(SESSION, createStatus());

      await tick();
      expect(forwardSession).not.toHaveBeenCalled();
      const held = await current();
      expect(held.holds?.session?.reason).toBe('stamp_invalid'); // marked line, no record; stamp_pending needs a session without hooks
      expect(held.cursors.hooks).toBe(0);
      expect(held.waitTicks).toBe(0);

      await stamp('A'); // the hold was the only thing in the way: the next tick sends without any wait
      await tick();
      expect(forwardSession).toHaveBeenCalledWith(SESSION, true, evidenceCreds, expect.objectContaining({ class: 'unknown' }), expect.anything(), expect.anything());
    } finally {
      delete process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
    }
  });

  it('unknown capability (no policy cache) holds a new OTLP-only session stamp_pending too', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
    await writeStatus(SESSION, createStatus());

    await tick();
    expect((await current()).holds?.session?.reason).toBe('stamp_pending');
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('a pre-epoch OTLP-only session stays on the legacy wait path', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    await epochAt(Date.now() + 3_600_000);
    await evidenceCapable();
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
    await writeStatus(SESSION, createStatus());

    await tick();
    const status = await current();
    expect(status.holds).toBeUndefined();
    expect(status.sendMode).toBe('legacy');
    expect(status.waitTicks).toBe(1);
  });

  it('marked hooks without a valid record are held stamp_invalid, never sent evidence-free', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    await evidenceCapable();
    await seed({ [`${SESSION}.hooks.ndjson`]: hookEnvelope('A', true), [`${SESSION}.otel_logs.bin`]: 'abc' });
    await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });

    await tick();
    const status = await current();
    expect(status.holds?.session?.reason).toBe('stamp_invalid');
    expect(status.evidenceMarked).toBe(true);
    expect(status.cursors).toEqual({ hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 });
    expect(forwardSession).not.toHaveBeenCalled();
  });

  it('unmarked hooks without a record follow the legacy path (unstamped_legacy)', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    await evidenceCapable();
    await seed({ [`${SESSION}.hooks.ndjson`]: hookEnvelope('A', false), [`${SESSION}.otel_logs.bin`]: 'abc' });
    await writeStatus(SESSION, { ...createStatus(), project: 'A', projectScanned: true });

    await tick();
    expect((await current()).sendMode).toBe('legacy');
    expect(forwardSession).toHaveBeenCalledWith(SESSION, false, evidenceCreds, undefined, expect.anything(), expect.anything());
  });

  it('past heldRetentionMs the held range is dropped with the recorded loss reason no_evidence_timeout', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    const { logger } = await import('@/utils/logger.js');
    await evidenceCapable();
    await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde', [`${SESSION}.otel_traces.bin`]: 'xyz' });
    await writeStatus(SESSION, {
      ...createStatus(),
      holds: { session: { reason: 'stamp_pending', since: Date.now() - 25 * 3_600_000 } },
    });

    await tick();
    const status = await current();
    expect(status.cursors).toEqual({ hooks: 0, logs: 5, metrics: 0, traces: 3, logsJson: 0, metricsJson: 0, tracesJson: 0 });
    expect(status.lastLoss).toMatchObject({ reason: 'no_evidence_timeout', bytes: 8 });
    expect(status.holds).toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
    expect(forwardSession).not.toHaveBeenCalled();
  });

  describe('new-contract wiring (stop marker, contract advertisement, hold expiry)', () => {
    async function stampNewContract(overrides: Partial<import('@/agents/core/evidence/record-store.js').EvidenceFields> = {}): Promise<string> {
      const { createOrRead } = await import('@/agents/core/evidence/record-store.js');
      const { key, api_identity, owner_hash } = await identity();
      const r = await createOrRead(key, {
        session_id: SESSION, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', project: 'A',
        project_source: 'profile', api_identity, owner_hash, funding_route: 'subscription', collection_generation: 0,
        ...overrides,
      });
      expect(r.kind).toBe('created');
      return key;
    }
    async function seedPending(holdSince?: number): Promise<void> {
      const { writeStatus, createStatus } = await import('../session-status.js');
      await seed({ [`${SESSION}.hooks.ndjson`]: hookEnvelope('A', true), [`${SESSION}.otel_logs.bin`]: 'abcde' });
      await writeStatus(SESSION, {
        ...createStatus(), project: 'A', projectScanned: true,
        ...(holdSince ? { holds: { session: { reason: 'publication_contract_unavailable', since: holdSince } } } : {}),
      } as never);
    }
    afterEach(() => vi.unstubAllGlobals());

    it.each([200, 404])('a safe new routed session reaches the forwarder on an old backend (policy status %s)', async (status) => {
      const { forwardSession } = await import('../forwarder.js');
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ organizations: [], version: 'v1' }), { status }));
      await stampNewContract({ routed_via_codemie: true, funding_route: 'api_based', negotiate_publication: true });
      await seedPending();
      await tick();
      expect(forwardSession).toHaveBeenCalledWith(SESSION, false, expect.anything(),
        expect.objectContaining({ class: 'codemie' }), expect.anything(), expect.anything());
      expect((await current()).sendMode).toBe('evidence'); // local guards retained even with legacy wire headers
      expect((await current()).holds?.session).toBeUndefined();
    });

    it.each([
      [{ organization: 'Personal' }, 'work_consent_required'], // Personal without consent: nothing leaves, whatever the backend
      [{ consent_ref: 'abcdef0123456789', routed_via_codemie: true }, 'publication_contract_unavailable'],
      [{ routing_proof: 'unproven' as const, routed_via_codemie: true }, 'publication_contract_unavailable'],
      [{}, 'work_consent_required'], // Unknown + confirmed subscription, no consent
    ])('a new unsafe or unclassified session stays held on an old backend: %j', async (overrides, reason) => {
      const { forwardSession } = await import('../forwarder.js');
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ organizations: ['Acme'], version: 'v1' }), { status: 200 }));
      await stampNewContract({ negotiate_publication: true, ...overrides });
      await seedPending();
      await tick();
      expect(forwardSession).not.toHaveBeenCalled();
      expect((await current()).holds?.session?.reason).toBe(reason);
    });

    it('a stop marker holds publication_stopped and nothing is forwarded', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const { writeStop } = await import('@/agents/core/evidence/stop-marker.js');
      await evidenceCapable();
      const key = await stampNewContract();
      await writeStop(key, 'folder_changed', SESSION);
      await seedPending();
      await tick();
      expect((await current()).holds?.session?.reason).toBe('publication_stopped');
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('an authoritative backend that does not advertise the contract: held with the "not ready" notice, never sent as legacy', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const { takeNotice, isStopped } = await import('@/agents/core/evidence/stop-marker.js');
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ organizations: [], version: 'v1' }), { status: 200 }));
      await evidenceCapable();
      const key = await stampNewContract();
      await seedPending();
      await tick();
      expect((await current()).holds?.session?.reason).toBe('publication_contract_unavailable');
      expect(await takeNotice(key)).toBe('hold_contract_unavailable');
      expect(await isStopped(key)).toBe(false);
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('capability unknown (backend unreachable): still held and fail closed, but the notice says it could not be confirmed', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const { takeNotice, isStopped } = await import('@/agents/core/evidence/stop-marker.js');
      vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
      const key = await stampNewContract();
      await seedPending();
      await tick();
      expect((await current()).holds?.session?.reason).toBe('publication_contract_unavailable');
      expect(await takeNotice(key)).toBe('hold_state_unknown');
      expect(await isStopped(key)).toBe(false);
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('past the retention bound the hold expires: queued data is lost with a recorded reason and the session stops (hold_expired)', async () => {
      const { forwardSession } = await import('../forwarder.js');
      const { takeNotice, isStopped } = await import('@/agents/core/evidence/stop-marker.js');
      vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
      const key = await stampNewContract();
      await seedPending(Date.now() - 25 * 3_600_000);
      await tick();
      const status = await current();
      expect(status.lastLoss).toMatchObject({ reason: 'publication_contract_unavailable' });
      expect(await isStopped(key)).toBe(true);
      expect(await takeNotice(key)).toBe('hold_expired');
      expect(forwardSession).not.toHaveBeenCalled();
    });
  });

  it('AC8: a stamped session without a project is forwarded and nothing is discarded locally', async () => {
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { forwardSession } = await import('../forwarder.js');
    await evidenceCapable();
    await stamp(undefined);
    await seed({ [`${SESSION}.hooks.ndjson`]: hookEnvelope('', true), [`${SESSION}.otel_logs.bin`]: 'abc' });
    await writeStatus(SESSION, { ...createStatus(), projectScanned: true });

    await tick();
    expect(forwardSession).toHaveBeenCalledWith(SESSION, false, evidenceCreds, expect.objectContaining({ class: 'unknown' }), expect.anything(), expect.anything());
    const status = await current();
    expect(status.sendMode).toBe('evidence');
    expect(status.project).toBeUndefined();
    expect(status.cursors).toEqual({ hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 });
  });

  describe('classification consumer seam and sticky verdict (Task 14)', () => {
    const OTHER = { organizations: ['Other'], version: 'v1' };
    const policyFetch = (body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

    async function cachePolicy(policy: unknown, now?: number): Promise<void> {
      const { refreshPolicy } = await import('../policy-cache.js');
      const { api_identity, owner_hash } = await identity();
      await refreshPolicy({ api_identity, owner_hash }, { routeBase: `${API}/v1/analytics/cli-analytics`, headers: { Cookie: 'fabricated' }, fetchImpl: policyFetch(policy), now });
    }

    afterEach(async () => {
      const { setClassificationConsumer } = await import('../classification.js');
      setClassificationConsumer(undefined);
      vi.unstubAllGlobals();
      const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
      vi.mocked(readState).mockResolvedValue(null);
    });

    async function seedStamped(): Promise<void> {
      const { writeStatus, createStatus } = await import('../session-status.js');
      await stamp('A', 'Acme');
      await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
      await writeStatus(SESSION, createStatus());
    }

    it('AC3: no usable policy: an organization that may still turn out Personal is held unresolved, never forwarded as unknown', async () => {
      const { forwardSession } = await import('../forwarder.js');
      await seedStamped();
      await tick();
      expect((await current()).holds?.session?.reason).toBe('classification_unresolved');
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('AC3: an explicit withhold keeps the session unsent and unmoved; past retention it records classification_unresolved', async () => {
      const { setClassificationConsumer } = await import('../classification.js');
      const { writeStatus } = await import('../session-status.js');
      const { forwardSession } = await import('../forwarder.js');
      setClassificationConsumer(() => 'withhold');
      await cachePolicy({ organizations: ['Acme'], version: 'v1' }); // corporate: the consumer, not the consent rule, withholds
      await seedStamped();

      await tick();
      const held = await current();
      expect(held.holds?.session?.reason).toBe('classification_unresolved');
      expect(held.cursors.logs).toBe(0);
      expect(forwardSession).not.toHaveBeenCalled();
      const since = held.holds?.session?.since;
      await tick();
      expect((await current()).holds?.session?.since).toBe(since);

      await writeStatus(SESSION, { ...(await current()), holds: { session: { reason: 'classification_unresolved', since: Date.now() - 25 * 3_600_000 } } });
      await tick();
      const lost = await current();
      expect(lost.lastLoss).toMatchObject({ reason: 'classification_unresolved', bytes: 5 });
      expect(lost.cursors.logs).toBe(5);
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('AC3: a consumer withhold is re-decided after a refresh supplies a policy, then sent', async () => {
      const { setClassificationConsumer } = await import('../classification.js');
      const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
      const { forwardSession } = await import('../forwarder.js');
      setClassificationConsumer((r) => (r.status === 'indeterminate' ? 'withhold' : 'forward'));
      await seedStamped();

      vi.mocked(readState).mockResolvedValue(null); // no daemon endpoint: nothing is decided, fetched or sent
      await tick();
      // CR-009: not a silent stall: the session is held under a named reason.
      expect((await current()).holds?.session?.reason).toBe('analytics_endpoint_mismatch');
      expect(forwardSession).not.toHaveBeenCalled();

      vi.mocked(readState).mockResolvedValue({ targetUrl: API } as never);
      vi.stubGlobal('fetch', policyFetch({ organizations: ['acme'], version: 'v7' }));
      await tick();
      expect(forwardSession).toHaveBeenCalledWith(
        SESSION, false, evidenceCreds, expect.objectContaining({ class: 'corporate', policy_version: 'v7' }), expect.anything()
      , expect.anything());
      expect((await current()).holds).toBeUndefined();
    });

    it('CR-011: an unrepresentable known org is held organization_encoding_unsupported (bytes kept), sent once the policy advertises it', async () => {
      const { writeStatus, createStatus } = await import('../session-status.js');
      const { forwardSession } = await import('../forwarder.js');
      const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
      vi.mocked(readState).mockResolvedValue({ targetUrl: API } as never);
      await stamp('A', 'Яндекс');
      await seed({ [`${SESSION}.otel_logs.bin`]: 'abcde' });
      await writeStatus(SESSION, createStatus());

      await cachePolicy({ organizations: ['Яндекс'], version: 'v1' });
      await tick();
      expect((await current()).holds?.session?.reason).toBe('organization_encoding_unsupported');
      expect(forwardSession).not.toHaveBeenCalled();
      expect((await current()).lastLoss).toBeUndefined();

      await cachePolicy({ organizations: ['Яндекс'], version: 'v1', organization_encodings: ['utf8-b64u.v1'] });
      await tick();
      expect(forwardSession).toHaveBeenCalledWith(
        SESSION, false, evidenceCreds, expect.objectContaining({ class: 'corporate' }), expect.anything()
      , expect.anything());
      expect((await current()).holds).toBeUndefined();
    });

    it('AC16: a first determinate Personal is recorded, and neither it nor its policy expiry ever lets it out without work consent', async () => {
      const { readVerdict } = await import('../verdict-store.js');
      const { forwardSession } = await import('../forwarder.js');
      await cachePolicy(OTHER);
      await seedStamped();
      await tick();
      expect(await readVerdict((await identity()).key)).toMatchObject({ class: 'personal', policy_version: 'v1' });
      expect((await current()).holds?.session?.reason).toBe('work_consent_required');

      await cachePolicy(OTHER, Date.now() - 25 * 3_600_000); // evidence-capable, policy expired
      await tick();
      expect((await current()).holds?.session?.reason).toBe('work_consent_required'); // sticky verdict, same decision
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('AC16: a sticky Personal under unknown capability is held personal_not_forwardable, never stripped', async () => {
      const { rm: remove, readdir } = await import('node:fs/promises');
      const { evidenceDir } = await import('@/agents/core/evidence/record-store.js');
      const { forwardSession } = await import('../forwarder.js');
      await cachePolicy(OTHER);
      await seedStamped();
      await tick();
      for (const f of (await readdir(evidenceDir())).filter((n) => n.endsWith('.policy.json'))) {
        await remove(join(evidenceDir(), f)); // capability unknown, no policy
      }
      vi.mocked(forwardSession).mockClear();
      await tick();
      expect((await current()).holds?.session?.reason).toBe('personal_not_forwardable');
      expect(forwardSession).not.toHaveBeenCalled();
    });

    it('IR-CLI002: a corrupt or unreadable sticky verdict plus a legacy downgrade never reaches a legacy (evidence-free) send', async () => {
      const { writeFile, rm: remove, mkdir } = await import('node:fs/promises');
      const { evidenceDir, verdictFileName } = await import('@/agents/core/evidence/record-store.js');
      const { refreshPolicy } = await import('../policy-cache.js');
      const { forwardSession } = await import('../forwarder.js');
      await cachePolicy(OTHER);
      await seedStamped();
      await tick(); // Personal without consent: held, nothing sent; the verdict is persisted
      expect(forwardSession).not.toHaveBeenCalled();

      const { key, api_identity, owner_hash } = await identity();
      const file = join(evidenceDir(), verdictFileName(key));
      const legacy = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
      for (const corrupt of ['file', 'dir'] as const) {
        await remove(file, { recursive: true, force: true });
        if (corrupt === 'file') await writeFile(file, '{not json');
        else await mkdir(file); // read fails with EISDIR, not ENOENT
        // Capability downgrade: an authenticated 404 makes the backend legacy; no policy is usable.
        await refreshPolicy({ api_identity, owner_hash }, { routeBase: `${API}/v1/analytics/cli-analytics`, headers: { Cookie: 'x' }, fetchImpl: legacy, force: true });
        vi.mocked(forwardSession).mockClear();
        await tick();
        expect((await current()).holds?.session?.reason).toBe('personal_not_forwardable');
        expect(forwardSession).not.toHaveBeenCalled();
      }
    });

    it('IR-CLI003: the daemon endpoint must equal the credential identity (origin and base path) before any fetch or send', async () => {
      const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
      const { forwardSession } = await import('../forwarder.js');
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      await seedStamped();
      const wrong = [
        'https://other.example.net/code-assistant-api', // same owner, other origin
        'https://analytics.example.com/another-deployment', // same origin, other deployment
        'https://analytics.example.com', // base path missing
      ];
      for (const targetUrl of wrong) {
        vi.mocked(readState).mockResolvedValue({ targetUrl } as never);
        await tick();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(forwardSession).not.toHaveBeenCalled();
      }
      // A stale daemon whose model target differs but which records the matching CodeMie API URL is fine.
      vi.mocked(readState).mockResolvedValue({ targetUrl: 'https://llm-gateway.example.com', syncCodeMieUrl: API + '/' } as never);
      vi.stubGlobal('fetch', policyFetch({ organizations: ['acme'], version: 'v9' }));
      await tick();
      expect(forwardSession).toHaveBeenCalledWith(
        SESSION, false, evidenceCreds, expect.objectContaining({ class: 'corporate' }), expect.objectContaining({ baseUrl: API })
      , expect.anything());
    });

    it('IR-CLI003: real profile shapes resolve the analytics endpoint; mismatches still fail closed', async () => {
      const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
      const { forwardSession } = await import('../forwarder.js');
      const ORIGIN = new URL(API).origin; // bare host: connect-orchestrator passes raw config.codeMieUrl
      const GW = 'https://llm-gateway.example.com';
      const sent = async (state: Record<string, unknown>): Promise<string | undefined> => {
        vi.mocked(forwardSession).mockClear();
        vi.mocked(readState).mockResolvedValue(state as never);
        vi.stubGlobal('fetch', policyFetch({ organizations: ['acme'], version: 'v9' }));
        await tick();
        return vi.mocked(forwardSession).mock.calls[0]?.[4]?.baseUrl;
      };
      await seedStamped();
      // Standard SSO: bare-host syncCodeMieUrl + separate model gateway; the base path is the CodeMie API's.
      expect(await sent({ targetUrl: GW, syncCodeMieUrl: ORIGIN })).toBe(API);
      expect(await sent({ targetUrl: GW, syncCodeMieUrl: ORIGIN + '/' })).toBe(API);
      // Explicit/discovered syncApiUrl wins over a host that would derive a different base path.
      expect(await sent({ targetUrl: GW, syncApiUrl: API, syncCodeMieUrl: 'https://other.example.net' })).toBe(API);
      // Validated form == destination: canonical base, never the raw trailing-slash/repeated-slash candidate.
      expect(await sent({ targetUrl: GW, syncApiUrl: API + '/' })).toBe(API);
      expect(await sent({ targetUrl: GW, syncApiUrl: ORIGIN + '//code-assistant-api//' })).toBe(API);
      // Stale syncApiUrl but a syncCodeMieUrl that does match the credentials.
      expect(await sent({ targetUrl: GW, syncApiUrl: 'https://old.example.net/code-assistant-api', syncCodeMieUrl: ORIGIN })).toBe(API);
      // Legacy / no sync URLs: the daemon target is the analytics endpoint.
      expect(await sent({ targetUrl: API })).toBe(API);
      // Genuine mismatches fail closed (cross-host, cross-base-path, gateway only, bare target without sync).
      for (const state of [
        { targetUrl: GW, syncCodeMieUrl: 'https://other.example.net' },
        { targetUrl: GW, syncApiUrl: ORIGIN + '/another-deployment' },
        { targetUrl: GW },
        { targetUrl: ORIGIN },
      ]) expect(await sent(state)).toBeUndefined();
    });

    it('AC18: a backend discard recorded with the cursor advance is persisted as lastDiscard', async () => {
      const { advanceCursor, writeStatus, createStatus } = await import('../session-status.js');
      await writeStatus(SESSION, createStatus());
      await advanceCursor(SESSION, 'hooks', 42, { reason: 'session_project_conflict', stream: 'hooks', bytes: 42, at: 1_000 });
      const status = await current();
      expect(status.cursors.hooks).toBe(42);
      expect(status.lastDiscard).toEqual({ reason: 'session_project_conflict', stream: 'hooks', bytes: 42, at: 1_000 });
    });
  });
});
