/**
 * EPMCDME-18473: a background session open across a move of the stored destination. Before the hook's rebind arrives, the
 * new destination's daemon holds the previous destination's bytes (never a project conflict, never a send); the rebind moves
 * them to the owner-pending queue bound to the previous destination's spool segment, rebinds the session's project, and
 * the next tick sends only what was spooled after it. Real: spool files, status, record store, owner-pending queue,
 * forwarder, tick. Faked: fetch, daemon state, policy cache, preferences, Date and the logger.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ root: '' }));
const readStateMock = vi.hoisted(() => vi.fn());

vi.mock('../spool-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spool-paths.js')>();
  const { join: pathJoin } = await import('node:path');
  const ext: Record<string, string> = {
    hooks: '.hooks.ndjson', logs: '.otel_logs.bin', metrics: '.otel_metrics.bin', traces: '.otel_traces.bin',
    logsJson: '.otel_logs.ndjson', metricsJson: '.otel_metrics.ndjson', tracesJson: '.otel_traces.ndjson',
  };
  return {
    ...actual,
    spoolRoot: (): string => state.root,
    streamFile: (sessionId: string, stream: string): string => pathJoin(state.root, sessionId + ext[stream]),
    statusFile: (sessionId: string): string => pathJoin(state.root, sessionId + '.status'),
  };
});
vi.mock('../policy-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../policy-cache.js')>();
  const current = () => ({
    policy: { organizations: ['Acme'], version: 'v1' }, capability: 'evidence' as const, usable: true, refreshDue: false, publicationContracts: ['1'],
  });
  return { ...actual, getPolicyState: vi.fn(async () => current()), refreshPolicy: vi.fn(async () => current()) };
});
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js', () => ({
  readClaudeAnalyticsPreferences: vi.fn(async () => ({ kind: 'ok', value: { collectionGeneration: 0 } })),
}));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: (): boolean => false, markCredentialsStale: vi.fn() }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SESSION = 'sess-move';
const API = 'https://api.example.com/code-assistant-api';
const ENV1 = { environmentUrl: API, owner: 'a@example.com' };
const ENV2 = { environmentUrl: API, owner: 'b@example.com' };
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: { _oauth2_proxy: 'cookie-B' }, apiUrl: API, email: ENV2.owner } }, API);
const T0 = Date.UTC(2026, 11, 7, 9);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const line = (project: string, id: string) =>
  JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: project, event_id: id }), evidence_v: 1 }) + '\n';
const LINE_A = line('Proj A', 'a-1');
const LINE_C = line('Proj C', 'c-1');
const echoed = { 'content-type': 'application/json', 'X-CodeMie-Publication-Contract': '1', 'X-CodeMie-Destination': 'personal' };

describe('a session rebound to a moved destination (EPMCDME-18473)', () => {
  const fetchMock = vi.fn();
  let home = '';
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-rebind-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-rebind-home-'));
    process.env.CODEMIE_HOME = home;
    vi.resetModules();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200, headers: echoed }));
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    vi.stubGlobal('fetch', fetchMock);
    readStateMock.mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: API, syncApiUrl: API });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(state.root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  async function daemon(newProject = 'Proj C') {
    const rs = await import('@/agents/core/evidence/record-store.js');
    const rm = await import('@/agents/core/evidence/rebind-marker.js');
    const spool = await import('../spool-io.js');
    const status = await import('../session-status.js');
    const op = await import('@/agents/core/evidence/owner-pending.js');
    const { processSessionTick } = await import('../tick-processor.js');
    const { forwardSession } = await import('../forwarder.js');
    const { processPendingOwner } = await import('../owner-pending-replay.js');
    const { spoolSegment, NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const id = spool.forwarderIdentity(credentials as never)!;
    const record = {
      session_id: SESSION, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', organization: 'Acme',
      project_source: 'profile', po: 'p', funding_route: 'subscription', collection_generation: 0, negotiate_publication: true,
    };
    // The new destination's record (env-2 login), made by the hook that carried the rebind.
    const newKey = rs.recordKey(id.api_identity, id.owner_hash, SESSION);
    await rs.createOrRead(newKey, { ...record, project: newProject, api_identity: id.api_identity, owner_hash: id.owner_hash } as never);
    // The previous destination's record, on disk as its hook made it: the rebind names it, the daemon reads its fields.
    const oldFields = { ...record, project: 'Proj A', api_identity: id.api_identity, owner_hash: 'a'.repeat(64) };
    await rs.createOrRead(rs.recordKey(oldFields.api_identity, oldFields.owner_hash, SESSION), oldFields as never);
    // Lines of Proj A spooled under the previous destination, still pending.
    await spool.appendSpool(SESSION, 'hooks', LINE_A, ['Proj A']);
    const seeded = (await status.readStatus(SESSION))!;
    await status.writeStatus(SESSION, { ...seeded, sendMode: 'evidence', evidenceMarked: true });
    const tick = () => processSessionTick(SESSION, credentials as never);
    const read = async () => (await status.readStatus(SESSION))!;
    const rebind = (from: string, fields: Record<string, unknown> = oldFields) => ({ from, api_identity: String(fields.api_identity), owner_hash: String(fields.owner_hash), agentName: 'claude-code-otlp' });
    const send = () => forwardSession(SESSION, true, credentials as never);
    const markRebind = (from: string) => rm.markRebind(newKey, { from, fields: oldFields });
    return { spool, op, tick, send, read, rebind, markRebind, processPendingOwner, seg1: spoolSegment(ENV1), seg2: spoolSegment(ENV2), NO_DESTINATION_HOLD };
  }
  const bodies = () => fetchMock.mock.calls.map((c) => String((c[1] as { body?: unknown }).body ?? ''));

  it('before the rebind arrives, the previous destination\'s bytes are held stamp_invalid: no send, no project conflict', async () => {
    const d = await daemon();
    await d.tick();
    await d.send();
    expect(fetchMock).not.toHaveBeenCalled();
    const s = await d.read();
    expect(s.projectConflict).toBeUndefined();
    expect(s.holds?.session?.reason).toBe('stamp_invalid');
  });

  it('the rebind holds the earlier bytes for the previous destination only and the tick sends only the new project\'s lines', async () => {
    const d = await daemon();
    await d.tick(); // held: the record names Proj C, the status Proj A
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await d.spool.appendSpool(SESSION, 'hooks', LINE_C, ['Proj C'], { rebind: d.rebind(d.seg1) })).toBe(true);
    const s = await d.read();
    expect(s.cursors.hooks).toBe(Buffer.byteLength(LINE_A));
    expect(s.project).toBe('Proj C');
    expect(s.rebound).toBe(d.seg1);
    expect(s.projectConflict).toBeUndefined();
    expect(s.holds?.session).toBeUndefined();
    const held = await d.op.listPendingOwnerEntries();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ binding: d.op.fpDirName(d.seg1), fp: d.seg1, session_id: SESSION, agentName: 'claude-code-otlp' });
    expect(held[0].events).toEqual([expect.objectContaining({ codemie_project_name: 'Proj A', event_id: 'a-1' })]);
    expect(held[0].fields).not.toHaveProperty('owner_hash');
    expect(held[0].fields).toMatchObject({ project: 'Proj A', organization: 'Acme', session_id: SESSION });

    // A retried batch with the same rebind does not hold anything twice.
    await d.spool.appendSpool(SESSION, 'hooks', line('Proj C', 'c-2'), ['Proj C'], { rebind: d.rebind(d.seg1) });
    expect(await d.op.listPendingOwnerEntries()).toHaveLength(1);

    await d.tick();
    await d.send(); // the tick decided the session's evidence; the forwarder sends what it allows
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodies()[0]).toContain('c-1');
    expect(bodies()[0]).not.toContain('a-1');
  });

  it('the new destination\'s daemon never replays the held bytes; they are dropped after the retention window', async () => {
    const d = await daemon();
    await d.spool.appendSpool(SESSION, 'hooks', LINE_C, ['Proj C'], { rebind: d.rebind(d.seg1) });
    await d.processPendingOwner(credentials as never, Date.now(), undefined, d.seg2);
    expect(await d.op.listPendingOwnerEntries()).toHaveLength(1);
    await d.processPendingOwner(undefined, T0 + DAY + MIN);
    expect(await d.op.listPendingOwnerEntries()).toHaveLength(0);
  });

  it('with no known previous destination the earlier bytes are a recorded loss, never held for any destination', async () => {
    const d = await daemon();
    await d.spool.appendSpool(SESSION, 'hooks', LINE_C, ['Proj C'], { rebind: d.rebind(d.NO_DESTINATION_HOLD) });
    expect(await d.op.listPendingOwnerEntries()).toHaveLength(0);
    const s = await d.read();
    expect(s.cursors.hooks).toBe(Buffer.byteLength(LINE_A));
    expect(s.lastLoss).toMatchObject({ reason: 'stamp_invalid', bytes: Buffer.byteLength(LINE_A) });
    expect(s.project).toBe('Proj C');
  });

  it('the same project name under both destinations: a recorded, unapplied rebind still holds the earlier bytes', async () => {
    const d = await daemon('Proj A'); // the new destination's record names the same project as the earlier lines
    expect(await d.markRebind(d.seg1)).toBe(true); // what the hook's gate wrote before the stamp
    await d.tick();
    await d.send();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await d.read()).holds?.session?.reason).toBe('stamp_invalid');

    await d.spool.appendSpool(SESSION, 'hooks', line('Proj A', 'c-1'), ['Proj A'], { rebind: d.rebind(d.seg1) });
    await d.tick();
    await d.send();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodies()[0]).toContain('c-1');
    expect(bodies()[0]).not.toContain('a-1');
  });

  it('record fields come from the record store, never the request: a rebind naming no stored record holds nothing', async () => {
    const { parseRebind } = await import('../destination-rebind.js');
    const SEG = `dest-${'1'.repeat(32)}`;
    const forged = parseRebind({ from: SEG, fields: { api_identity: API, owner_hash: 'a'.repeat(64), project: 'Evil', organization: 'Evil' } }, 'claude-code-otlp');
    expect(forged).toEqual({ from: SEG, api_identity: API, owner_hash: 'a'.repeat(64), agentName: 'claude-code-otlp' });
    expect(parseRebind({ from: SEG, fields: { project: 'Evil' } }, 'claude-code-otlp')).toBeUndefined();
    expect(parseRebind({ from: SEG, fields: { api_identity: '', owner_hash: 'a'.repeat(64) } }, 'claude-code-otlp')).toBeUndefined();

    const d = await daemon();
    await d.spool.appendSpool(SESSION, 'hooks', LINE_C, ['Proj C'], { rebind: d.rebind(d.seg1, { api_identity: API, owner_hash: 'd'.repeat(64) }) });
    expect(await d.op.listPendingOwnerEntries()).toHaveLength(0);
    const s = await d.read();
    expect(s.cursors.hooks).toBe(Buffer.byteLength(LINE_A));
    expect(s.lastLoss).toMatchObject({ reason: 'stamp_invalid', bytes: Buffer.byteLength(LINE_A) });
  });
});
