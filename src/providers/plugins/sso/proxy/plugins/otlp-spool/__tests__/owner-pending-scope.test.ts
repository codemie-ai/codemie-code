/**
 * Owner-pending replay re-checks the scope of an already-recorded session: content held during an identity outage
 * is appended only when it still fits the record's project (a folder move stops the session and drops it).
 * Real: pending store, replay, record store, stop marker, spool; faked: daemon state, auth state and logger.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ root: '' }));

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
vi.mock('../auth-state.js', () => ({ areCredentialsStale: (): boolean => false, markCredentialsStale: vi.fn() }));
const projectMock = vi.hoisted(() => vi.fn());
vi.mock('@/agents/core/event-fields/identity-fields.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveProjectAtCwd: projectMock,
}));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SESSION = 'sess-scope';
const API = 'https://api.example.com/code-assistant-api';
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: { _oauth2_proxy: 'cookie-A' }, apiUrl: API, email: 'a@example.com' } }, API);
const event = (n: number) => ({ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'work', event_id: `e${n}`, n });

describe('owner-pending replay scope', () => {
  let home = '';
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-scope-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-scope-home-'));
    process.env.CODEMIE_HOME = home;
    vi.resetModules();
  });
  afterEach(async () => {
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(state.root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  async function mods() {
    const store = await import('@/agents/core/evidence/owner-pending.js');
    const rs = await import('@/agents/core/evidence/record-store.js');
    const sm = await import('@/agents/core/evidence/stop-marker.js');
    const { credentialFingerprint } = await import('@/providers/core/credential-owner.js');
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const { processPendingOwner } = await import('../owner-pending-replay.js');
    const key = rs.recordKey(apiIdentity(API), ownerHash('a@example.com'), SESSION);
    const fields = (over: Record<string, unknown> = {}) => ({
      session_id: SESSION, launch_mode: 'native' as const, routed_via_codemie: false, routing_proof: 'proven' as const,
      project: 'work', project_source: 'none' as const, api_identity: apiIdentity(API),
      funding_route: 'subscription' as const, collection_generation: 0, negotiate_publication: true as const, ...over,
    });
    const hold = (n: number, projectAtCwd: string, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, fp: string = credentialFingerprint(credentials as never)) => store.enqueuePendingOwner({
      fp, agentName: 'claude-code-otlp', api_identity: apiIdentity(API),
      session_id: SESSION, fields: fields(over), cwd: join(tmpdir(), 'folder'), project_at_cwd: projectAtCwd, events: [{ ...event(n), ...extra }],
    }, Date.now() + n);
    const existing = (over: Record<string, unknown> = {}) =>
      rs.createOrRead(key, { ...fields(over), owner_hash: ownerHash('a@example.com') } as never);
    const hooksBytes = async (): Promise<number> => (await stat(join(state.root, SESSION + '.hooks.ndjson')).catch(() => ({ size: 0 }))).size;
    const queued = async (): Promise<number> => {
      let n = 0;
      const base = join(home, 'analytics', 'state', 'owner-pending');
      for (const dir of await readdir(base).catch(() => [] as string[])) n += (await readdir(join(base, dir))).filter((f) => f.endsWith('.json')).length;
      return n;
    };
    const capture = async (cwd: string, activeProfile: string) => {
      const { ClaudeCodeOtlpPlugin } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.js');
      const plugin = new ClaudeCodeOtlpPlugin() as unknown as { holdForOwner(c: object, p: object[], pending: object): Promise<boolean> };
      return plugin.holdForOwner({ cwd, sessionId: SESSION }, [event(1)], {
        fp: credentialFingerprint(credentials as never), fields: fields({ profile: activeProfile }),
      });
    };
    return {
      sm, key, hold, capture, existing, hooksBytes, queued,
      run: (now?: number) => processPendingOwner(credentials as never, now),
      runUnbound: (fp: string, project: string) => processPendingOwner(credentials as never, Date.now(), undefined, 'seg', { fp, project }),
    };
  }

  /** A recorded session with one held batch whose consent cannot be told: the store is unreadable. Returns the store as it was. */
  async function untold(m: Awaited<ReturnType<typeof mods>>): Promise<string> {
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const { consentStorePath, resolveConsent } = await import('@/agents/core/evidence/consent-store.js');
    const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
    const { connectFolder } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
    const scope = { api_identity: apiIdentity(API), owner_hash: ownerHash('a@example.com'), project: 'work' };
    const folder = join(tmpdir(), 'folder');
    await connectFolder(scope, folder);
    const consent_ref = (await resolveConsent(scope, folder))!;
    await writeAnswer(scope, 'yes');
    await m.existing({ po: 'p', consent_ref });
    await m.hold(1, 'work');
    const stored = await readFile(consentStorePath(), 'utf8');
    await writeFile(consentStorePath(), 'garbage');
    return stored;
  }

  it('content held for another folder is dropped and stops the recorded session; nothing reaches the spool', async () => {
    const m = await mods();
    await m.existing();
    expect(await m.hold(1, 'other')).toBe(true);
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(true);
    expect(await m.hooksBytes()).toBe(0);
    expect(await m.queued()).toBe(0);
  });

  it('a held batch whose fields carry an organization makes a valid record and no organization header', async () => {
    const m = await mods();
    await m.hold(1, 'work', { organization: "a@b.c's Organization" });
    await m.run();
    expect(await m.hooksBytes()).toBeGreaterThan(0);
    const { readRecord } = await import('@/agents/core/evidence/record-store.js');
    const found = await readRecord(m.key);
    expect(found).toMatchObject({ kind: 'existing', record: { session_id: SESSION, project: 'work' } });
    expect((found as { record: object }).record).not.toHaveProperty('organization');
    const { evidenceHeaders } = await import('../evidence-send.js');
    const headers = evidenceHeaders(SESSION, { record: (found as { record: object }).record, result: 'unknown', newContract: true, consent: false } as never);
    expect(Object.keys(headers).filter((name) => /organization/i.test(name))).toEqual([]);
    expect(JSON.stringify(headers)).not.toContain('a@b.c');
  });

  it('content held for the recorded project is appended (case-insensitive)', async () => {
    const m = await mods();
    await m.existing();
    await m.hold(1, 'WORK');
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(false);
    expect(await m.hooksBytes()).toBeGreaterThan(0);
  });

  it('a reduced held event keeps its redacted identity and binds the session reduction (CR-005, CR-006)', async () => {
    const { readFile } = await import('node:fs/promises');
    const m = await mods();
    await m.existing();
    await m.hold(1, 'work', {}, { analytics_reduction: true, user_email: 'REDACTED:USER-EMAIL', developer_name: 'REDACTED:USER-EMAIL' });
    await m.run();
    const line = JSON.parse((await readFile(join(state.root, SESSION + '.hooks.ndjson'), 'utf-8')).trim().split('\n')[0]) as { hookEvent: string };
    const sent = JSON.parse(line.hookEvent) as Record<string, unknown>;
    expect(sent['user_email']).toBe('REDACTED:USER-EMAIL');
    expect(sent['developer_name']).toBe('REDACTED:USER-EMAIL');
    expect(sent['identity_source']).not.toBe('jwt');
    expect(JSON.stringify(sent)).not.toContain('a@example.com');
    const { readStatus } = await import('../session-status.js');
    expect((await readStatus(SESSION))?.reduction).toBe(true);
  });

  it('a reduced batch held with no destination is replayed under the destination project, identity still redacted', async () => {
    const { readFile } = await import('node:fs/promises');
    const m = await mods();
    await m.hold(1, 'work', {}, { analytics_reduction: true, user_email: 'REDACTED:USER-EMAIL', developer_name: 'REDACTED:USER-EMAIL' }, 'unbound-fp');
    await m.runUnbound('unbound-fp', 'dest-project');
    const line = JSON.parse((await readFile(join(state.root, SESSION + '.hooks.ndjson'), 'utf-8')).trim().split('\n')[0]) as { hookEvent: string };
    const sent = JSON.parse(line.hookEvent) as Record<string, unknown>;
    expect(sent['codemie_project_name']).toBe('dest-project');
    expect(sent['user_email']).toBe('REDACTED:USER-EMAIL');
    expect(sent['identity_source']).not.toBe('jwt');
    expect(JSON.stringify(sent)).not.toContain('a@example.com');
  });

  it('a fresh session is still created from its held facts, but a later entry from another folder stops it', async () => {
    const m = await mods();
    await m.hold(1, 'work');
    await m.hold(2, 'other');
    await m.run();
    const afterFirstOnly = await m.hooksBytes();
    expect(afterFirstOnly).toBeGreaterThan(0);
    expect(await m.sm.isStopped(m.key)).toBe(true);
    expect(await m.queued()).toBe(0);
  });

  it('a collection-generation change during the outage stops the recorded session', async () => {
    const m = await mods();
    await m.existing();
    await m.hold(1, 'work', { collection_generation: 1 });
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(true);
    expect(await m.hooksBytes()).toBe(0);
  });

  it('a consent that cannot be told leaves the held content queued and the session open; it is appended once the consent can be told', async () => {
    const m = await mods();
    const { consentStorePath } = await import('@/agents/core/evidence/consent-store.js');
    const stored = await untold(m);

    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(false);
    expect(await m.queued()).toBe(1);
    expect(await m.hooksBytes()).toBe(0);

    await writeFile(consentStorePath(), stored);
    await m.run();
    expect(await m.queued()).toBe(0);
    expect(await m.hooksBytes()).toBeGreaterThan(0);
  });

  it('held content whose consent still cannot be told at the held retention expires as a named loss, with no stop', async () => {
    const m = await mods();
    const { heldRetentionMs } = await import('../spool-config.js');
    const { readStatus } = await import('../session-status.js');
    await untold(m);

    await m.run();
    expect(await m.queued()).toBe(1);

    await m.run(Date.now() + heldRetentionMs() + 60_000);
    expect(await m.queued()).toBe(0);
    expect(await m.hooksBytes()).toBe(0);
    expect((await readStatus(SESSION))?.stampLoss).toMatchObject({ reason: 'owner_unresolved_expired', events: 1 });
    expect(await m.sm.isStopped(m.key)).toBe(false);
  });

  const legacy = { funding_route: undefined, negotiate_publication: undefined, collection_generation: undefined };
  it('a session recorded without a frozen generation cannot prove continuity: stopped, held content dropped, never upgraded', async () => {
    const m = await mods();
    await m.existing(legacy);
    await m.hold(1, 'work', legacy); // even the recorded folder: there is no evidence the collection setting did not change
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(true);
    expect(await m.hooksBytes()).toBe(0);
    expect(await m.queued()).toBe(0);
    const found = await (await import('@/agents/core/evidence/record-store.js')).readRecord(m.key);
    expect(found?.kind === 'existing' && found.record.funding_route === undefined && found.record.collection_generation === undefined).toBe(true);
  });

  it('a record with a frozen generation but no funding claim is not rejected for the absent claim; scope changes still stop it', async () => {
    const noClaim = { funding_route: undefined, negotiate_publication: undefined };
    const m = await mods();
    await m.existing(noClaim);
    await m.hold(1, 'work', noClaim);
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(false);
    expect(await m.hooksBytes()).toBeGreaterThan(0);
    await m.hold(2, 'other', noClaim);
    await m.run();
    expect(await m.sm.isStopped(m.key)).toBe(true);
  });

  describe('captured through the real hook-time producer', () => {
    // Profile A resolves the work folder to projA (anything else is another project); profile B would say projB for any folder.
    beforeEach(() => {
      projectMock.mockReset().mockImplementation(async (cwd: string, profile?: string) =>
        profile === 'A' ? (cwd.endsWith('work') ? 'projA' : 'other') : 'projB');
    });

    it('an unchanged folder after the ACTIVE profile switched A->B is not a folder move', async () => {
      const m = await mods();
      await m.existing({ profile: 'A', project: 'projA' });
      expect(await m.capture(join(tmpdir(), 'work'), 'B')).toBe(true);
      await m.run();
      expect(await m.sm.isStopped(m.key)).toBe(false);
      expect(await m.hooksBytes()).toBeGreaterThan(0);
    });

    it('a real move during the outage is still rejected, whatever profile is active', async () => {
      const m = await mods();
      await m.existing({ profile: 'A', project: 'projA' });
      expect(await m.capture(join(tmpdir(), 'elsewhere'), 'B')).toBe(true);
      await m.run();
      expect(await m.sm.isStopped(m.key)).toBe(true);
      expect(await m.hooksBytes()).toBe(0);
    });

    it('a fresh session (no record) is captured with the current profile', async () => {
      const m = await mods();
      expect(await m.capture(join(tmpdir(), 'work'), 'B')).toBe(true);
      expect(projectMock).toHaveBeenCalledWith(join(tmpdir(), 'work'), 'B', { configuredWins: true, walkFromCwd: false });
    });
  });
});
