/**
 * EPMCDME-17142: native Claude publishes a Personal session, or an Unknown one with confirmed subscription funding, only
 * under explicit consent grant. Real stampEvidence, consent store, record store, tick and forwarder over a temp
 * CODEMIE_HOME; only the network (fetch), the daemon state, credentials and config/git lookups are faked. The assertion is
 * on the analytics POSTs the real forwarder makes (policy GETs are allowed), never on a UI.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  creds: undefined as unknown,
  cfg: { project: 'proj-orig' as string | undefined },
  be: {
    policy: { status: 200, body: { organizations: ['corp'], version: 'v1', publication_contracts: ['1'] } as unknown },
  },
}));

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: vi.fn().mockResolvedValue({ targetUrl: 'https://analytics.example.com' }),
  isDaemonAlive: vi.fn().mockResolvedValue(true),
  readConnectionRecord: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: async () => h.creds }));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    getActiveProfileName: async () => 'p',
    analyticsProjectOf: async () => undefined,
    load: async () => ({ name: 'p', codeMieProject: h.cfg.project }),
    hasLocalConfig: async () => false,
    resolveProjectOrigin: async () => 'profile',
    isLocalProfile: async () => false,
  },
}));
vi.mock('@/agents/core/session-project-pin.js', () => ({
  readPinnedProjectName: async () => undefined,
  pinProjectName: async (_s: string, p: string) => ({ project: p }),
}));
vi.mock('@/utils/processes.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/processes.js')>()),
  getRawGitOrigin: async () => 'https://git.example.com/org/repo.git',
}));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const jwt = (email: string): string => `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`;
const ENV = ['CODEMIE_HOME', 'OTLP_SEND_MAX_ATTEMPTS', 'CODEMIE_PROJECT', 'CLAUDE_PROJECT_DIR', 'CODEMIE_SESSION_ID'];
const saved: Record<string, string | undefined> = {};
let home: string;
let work: string;

async function load() {
  vi.resetModules();
  return {
    rec: await import('@/agents/core/evidence/record-store.js'),
    stamp: await import('@/agents/core/evidence/stamp.js'),
    consent: await import('@/agents/core/evidence/consent-store.js'),
    seed: await import('@/agents/core/evidence/__tests__/work-consent-seed.js'),
    stop: await import('@/agents/core/evidence/stop-marker.js'),
    io: await import('../spool-io.js'),
    tick: await import('../tick-processor.js'),
    st: await import('../session-status.js'),
    release: await import('../hold-release.js'),
  };
}
type M = Awaited<ReturnType<typeof load>>;

const credentials = () => h.creds as SSOAuth;
const identity = (m: M) => m.io.forwarderIdentity(credentials())!;
const keyOf = (m: M, sid: string) => m.rec.recordKey(identity(m).api_identity, identity(m).owner_hash, sid);

type Funding = 'subscription' | 'unknown' | undefined;
const stamp = (m: M, sid: string, org: string | undefined, funding: Funding) =>
  m.stamp.stampEvidence(
    { cwd: work, sessionId: sid },
    {
      organization: org,
      routing: { routed: false, routing_proof: 'proven' },
      ...(funding ? { funding_route: funding } : {}),
      collection_generation: 0,
    }
  );
const connect = (m: M, project = 'proj-orig') =>
  m.seed.connectFolder({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity, project }, work);
const disconnect = (m: M) => m.consent.disconnectFolder({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity }, work);

const hook = (m: M, sid: string) =>
  m.io.appendSpool(
    sid,
    'hooks',
    JSON.stringify({
      agentName: 'claude-code-otlp',
      hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: sid, codemie_project_name: 'proj-orig' }),
      evidence_v: 1,
    }) + '\n',
    ['proj-orig']
  );
const otlpBytes = async (m: M, sid: string) => {
  for (const stream of ['logs', 'metrics', 'traces'] as const) await m.io.appendSpool(sid, stream, 'abcde', ['proj-orig']);
};
const drain = (m: M, sid: string) => m.tick.processSessionTick(sid, credentials());
const posts = () =>
  h.fetch.mock.calls
    .filter(([, init]) => (init as RequestInit).method === 'POST')
    .map(([url, init]) => ({ url: String(url), headers: (init as RequestInit).headers as Record<string, string> }));
const hooksSize = (sid: string) => readFileSync(join(home, 'proxy', 'otlp-spool', `${sid}.hooks.ndjson`)).length;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'work-consent-pub-'));
  work = join(home, 'work');
  mkdirSync(work);
  for (const k of ENV) saved[k] = process.env[k];
  for (const k of ['CODEMIE_PROJECT', 'CLAUDE_PROJECT_DIR', 'CODEMIE_SESSION_ID']) delete process.env[k];
  process.env.CODEMIE_HOME = home;
  process.env.OTLP_SEND_MAX_ATTEMPTS = '0';
  h.creds = toSSOAuth({ type: 'cookie', record: { cookies: { codemie_access_token: jwt('dev@example.com') }, apiUrl: 'https://analytics.example.com', timestamp: 0 } }, 'https://analytics.example.com');
  h.cfg.project = 'proj-orig';
  h.be.policy = { status: 200, body: { organizations: ['corp'], version: 'v1', publication_contracts: ['1'] } };
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string, init: RequestInit) =>
    init.method === 'GET' && String(url).endsWith('/classification-policy')
      ? json(h.be.policy.status, h.be.policy.body)
      : json(200, {}, { 'X-CodeMie-Publication-Contract': '1', 'X-CodeMie-Destination': 'project', 'X-CodeMie-Bound-Project': 'proj-orig' })
  );
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(home, { recursive: true, force: true });
});

describe('Personal and Unknown+subscription sessions need explicit work consent to publish', () => {
  it.each([
    ['Personal (organization not in the policy)', 'Gmail Personal'],
    ['Unknown with confirmed subscription funding (no organization)', undefined],
  ])('%s, no consent: every stream stays local, nothing is acknowledged', async (_n, org) => {
    const m = await load();
    await stamp(m, 's1', org, 'subscription');
    await hook(m, 's1');
    await otlpBytes(m, 's1');
    await drain(m, 's1');

    expect(posts()).toEqual([]);
    const status = (await m.st.readStatus('s1'))!;
    expect(status.holds?.session?.reason).toBe('work_consent_required');
    expect(status.cursors).toMatchObject({ hooks: 0, logs: 0, metrics: 0, traces: 0 });
    const key = keyOf(m, 's1');
    const reason = await m.stop.takeNotice(key);
    expect(reason).toBe('work_consent_required');
    const { stopNoticeText } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.notice.js');
    const notice = stopNoticeText(reason!);
    expect(notice).toContain('codemie proxy analytics consent grant');
    expect(notice).toContain('codemie proxy analytics resend');
    expect(notice).not.toMatch(/retry|backend/i);
    await drain(m, 's1');
    expect(await m.stop.takeNotice(key)).toBeUndefined();
    expect(posts()).toEqual([]);
  });

  it.each([
    ['Personal', 'Gmail Personal', 'personal'],
    ['Unknown + subscription', undefined, 'unknown'],
  ])('positive control, %s with the folder connected before the session: it reaches the consented project', async (_n, org, subscriptionType) => {
    const m = await load();
    await connect(m);
    expect(await stamp(m, 's1', org, 'subscription')).toMatchObject({ ok: true, record: { consent_ref: expect.any(String) } });
    await hook(m, 's1');
    await drain(m, 's1');

    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers).toMatchObject({
      'X-CodeMie-Work-Consent': 'explicit-folder',
      'X-CodeMie-Project': 'proj-orig',
      'X-CodeMie-Subscription-Type': subscriptionType,
    });
    expect((await m.st.readStatus('s1'))!.cursors.hooks).toBe(hooksSize('s1'));
  });

  it('an all-folders consent authorizes a session in an unrelated folder, with the same header and the session\'s own project', async () => {
    const m = await load();
    const unrelated = join(home, 'unrelated');
    mkdirSync(unrelated);
    await m.seed.connectAllFolders({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity });
    expect(
      await m.stamp.stampEvidence(
        { cwd: unrelated, sessionId: 's1' },
        { organization: 'Gmail Personal', routing: { routed: false, routing_proof: 'proven' }, funding_route: 'subscription', collection_generation: 0 }
      )
    ).toMatchObject({ ok: true, record: { consent_ref: expect.any(String) } });
    await hook(m, 's1');
    await drain(m, 's1');

    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers).toMatchObject({
      'X-CodeMie-Work-Consent': 'explicit-folder',
      'X-CodeMie-Project': 'proj-orig',
      'X-CodeMie-Subscription-Type': 'personal',
    });

    const sent = posts().length;
    await hook(m, 's1');
    await m.consent.disconnectAllFolders({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity });
    await drain(m, 's1');
    expect(posts().length).toBe(sent);
  });

  it('a session stamped without consent records its canonical folder; a consented one does not', async () => {
    const m = await load();
    const { canonicalizePath } = await import('@/agents/core/project-allowlist.js');
    expect(await stamp(m, 's1', 'Gmail Personal', 'subscription')).toMatchObject({
      ok: true,
      record: { session_folder: await canonicalizePath(work) },
    });

    await connect(m);
    const consented = await stamp(m, 's2', 'Gmail Personal', 'subscription');
    expect(consented.ok).toBe(true);
    if (consented.ok) expect(consented.record).not.toHaveProperty('session_folder');
  });

  it('a corporate session, and an Unknown one without a subscription claim, are unchanged (no consent needed)', async () => {
    const m = await load();
    await stamp(m, 'corp', 'Corp', 'subscription');
    await stamp(m, 'unk', undefined, 'unknown');
    await stamp(m, 'old', undefined, undefined); // evidence without a funding claim never confirms a subscription
    for (const sid of ['corp', 'unk', 'old']) {
      await hook(m, sid);
      await drain(m, sid);
    }
    expect(posts().length).toBe(3);
  });

  it('old queued boundary: a record without a funding claim that is Personal stays local, and a later consent grant never grants it', async () => {
    const m = await load();
    await stamp(m, 's1', 'Gmail Personal', undefined);
    await hook(m, 's1'); // queued under the old record shape
    await drain(m, 's1');
    expect(posts()).toEqual([]);

    await connect(m); // connect after the fact: consent is never granted retroactively
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
    expect((await m.st.readStatus('s1'))!.cursors.hooks).toBe(0);
  });

  it('a session started before the folder was connected stays unconsented, new sessions are consented', async () => {
    const m = await load();
    await stamp(m, 'before', 'Gmail Personal', 'subscription');
    await connect(m);
    await stamp(m, 'after', 'Gmail Personal', 'subscription');
    for (const sid of ['before', 'after']) {
      await hook(m, sid);
      await drain(m, sid);
    }
    expect(posts().length).toBeGreaterThan(0);
    expect(posts().every((p) => p.headers['X-CodeMie-Session-Id'] === 'after')).toBe(true);
    expect((await m.st.readStatus('before'))!.holds?.session?.reason).toBe('work_consent_required');
  });

  it('revocation stops further publication, queued data included', async () => {
    const m = await load();
    await connect(m);
    await stamp(m, 's1', 'Gmail Personal', 'subscription');
    await hook(m, 's1');
    await drain(m, 's1');
    const sent = posts().length;
    expect(sent).toBeGreaterThan(0);

    await hook(m, 's1'); // queued behind the revocation
    await disconnect(m);
    await drain(m, 's1');
    expect(posts().length).toBe(sent);
    expect(await m.stop.isStopped(keyOf(m, 's1'))).toBe(true);
    expect((await m.st.readStatus('s1'))!.cursors.hooks).toBeLessThan(hooksSize('s1'));
  });

  it('a consent for another project (or folder) does not apply to the resolved destination', async () => {
    const m = await load();
    await connect(m, 'some-other-project');
    const stamped = await stamp(m, 's1', 'Gmail Personal', 'subscription');
    expect(stamped.ok && stamped.record.consent_ref).toBeFalsy();
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });

  it('unresolved policy: an organization that may still be Personal is not uploaded while the policy is unavailable', async () => {
    const m = await load();
    h.be.policy = { status: 500, body: {} };
    await stamp(m, 's1', 'Gmail Personal', 'subscription');
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
    expect((await m.st.readStatus('s1'))!.holds?.session?.reason).toBe('classification_unresolved');
  });

  it('a policy that lists the organization makes it corporate and publishes without consent', async () => {
    const m = await load();
    h.be.policy = { status: 200, body: { organizations: ['gmail personal'], version: 'v1', publication_contracts: ['1'] } };
    await stamp(m, 's1', 'Gmail Personal', 'subscription');
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers['X-CodeMie-Subscription-Type']).toBe('corporate');
    expect(posts()[0].headers).not.toHaveProperty('X-CodeMie-Work-Consent');
  });
});

describe('a confirmed-subscription record cannot reach the old-backend or persisted legacy path', () => {
  const legacyBackend = () => { h.be.policy = { status: 404, body: {} }; }; // authenticated 404 = genuinely old endpoint
  const persistLegacyMode = async (m: M, sid: string) =>
    m.st.writeStatus(sid, { ...m.st.createStatus(), sendMode: 'legacy' });
  const earlierImplementationRecord = async (m: M, sid: string, org?: string) =>
    m.rec.createOrRead(keyOf(m, sid), {
      session_id: sid, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', organization: org,
      project: 'proj-orig', project_source: 'profile', api_identity: identity(m).api_identity, owner_hash: identity(m).owner_hash,
      funding_route: 'subscription', collection_generation: 0, // funding claim but no `negotiate_publication` marker
    });

  it.each([
    ['Personal', 'Gmail Personal'],
    ['Unknown + subscription', undefined],
  ])('%s on a legacy backend with a persisted legacy sendMode: nothing is sent', async (_n, org) => {
    legacyBackend();
    const m = await load();
    await stamp(m, 's1', org, 'subscription');
    await persistLegacyMode(m, 's1');
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });

  it('a funding record from the earlier implementation (no negotiation marker) stays unsent on a legacy backend and under a persisted legacy sendMode', async () => {
    legacyBackend();
    const m = await load();
    expect((await earlierImplementationRecord(m, 's1', 'Gmail Personal')).kind).toBe('created');
    await persistLegacyMode(m, 's1');
    await hook(m, 's1');
    await drain(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });
});

describe('codemie proxy analytics resend: held sessions are released once what held them is resolved', () => {
  const HELD = 'work_consent_required';
  const heldPersonal = async (m: M, sid: string, cwd = work) => {
    await m.stamp.stampEvidence(
      { cwd, sessionId: sid },
      { organization: 'Gmail Personal', routing: { routed: false, routing_proof: 'proven' }, funding_route: 'subscription', collection_generation: 0 }
    );
    await hook(m, sid);
    await drain(m, sid);
    expect((await m.st.readStatus(sid))!.holds?.session?.reason).toBe(HELD);
  };
  const release = (m: M, options = {}) => m.release.releaseHeldSessions(identity(m), options);
  const recordFile = (m: M, sid: string) => join(m.rec.evidenceDir(), `${keyOf(m, sid)}.json`);

  it('a folder consent releases a session held in that folder; the next pass publishes all of it under the consent', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    expect(posts()).toEqual([]);

    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    await drain(m, 's1');

    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers).toMatchObject({ 'X-CodeMie-Work-Consent': 'explicit-folder', 'X-CodeMie-Project': 'proj-orig' });
    expect(Object.values(posts()[0].headers).join(' ')).not.toContain(work); // the folder never travels
    const status = (await m.st.readStatus('s1'))!;
    expect(status.cursors.hooks).toBe(hooksSize('s1'));
    expect(status.holds?.session).toBeUndefined();
    expect(await release(m)).toEqual([]); // nothing is held any more: a rerun is a no-op
  });

  it('a session held inside the signed-in login\'s destination segment is released next to the root one (CR-018)', async () => {
    const m = await load();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { withSpoolSegment } = await import('../spool-paths.js');
    const { claimSessionDestination } = await import('../session-destination.js');
    const recorded = { project: 'proj-orig', environmentUrl: credentials().apiUrl, owner: 'dev@example.com' };
    const segment = spoolSegment(recorded);
    await heldPersonal(m, 's1');
    // A segment session is delivered to its recorded destination: the session proxy recorded it when it spooled it.
    await claimSessionDestination('s2', recorded);
    await withSpoolSegment(segment, () => heldPersonal(m, 's2'));
    expect(await withSpoolSegment(segment, async () => (await m.st.readStatus('s2'))!.holds?.session?.reason)).toBe(HELD);
    await connect(m);

    // The root, then the segment: the segment session is released next to the root one.
    expect(await release(m, { segment })).toEqual([
      { sessionId: 's1', reason: HELD, outcome: 'released' },
      { sessionId: 's2', reason: HELD, outcome: 'released' },
    ]);
  });

  it('a consent on a parent folder releases a session held in a sub-folder', async () => {
    const m = await load();
    const sub = join(work, 'sub');
    mkdirSync(sub);
    await heldPersonal(m, 's1', sub);
    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
  });

  it('a consent on another folder, for another project, or under another account releases nothing', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere);
    await m.seed.connectFolder({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity, project: 'proj-orig' }, elsewhere);
    await connect(m, 'some-other-project');
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'no_consent' }]);
    await connect(m);
    const other = { ...identity(m), owner_hash: 'f'.repeat(64) };
    expect(await m.release.releaseHeldSessions(other)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'not_eligible' }]);
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });

  it('a session recorded by an older build is released by the consent granted for its project', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    const r = JSON.parse(readFileSync(recordFile(m, 's1'), 'utf-8'));
    delete r.session_folder;
    writeFileSync(recordFile(m, 's1'), JSON.stringify(r));
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'no_consent' }]);

    const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
    await writeAnswer({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity, project: 'proj-orig' }, 'yes');

    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
  });

  it('a session recorded by an older build is not covered by an earlier agreement narrower than the whole account', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    const r = JSON.parse(readFileSync(recordFile(m, 's1'), 'utf-8'));
    delete r.session_folder;
    writeFileSync(recordFile(m, 's1'), JSON.stringify(r));

    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'no_consent' }]);
    await m.seed.connectAllFolders({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity });
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    await drain(m, 's1');
    expect(posts().length).toBeGreaterThan(0);
  });

  it('a session that was never held (corporate) is not touched and gets no consent reference', async () => {
    const m = await load();
    await stamp(m, 'corp', 'Corp', 'subscription');
    await hook(m, 'corp');
    await connect(m);
    expect(await release(m)).toEqual([]);
    expect(await m.rec.readRecord(keyOf(m, 'corp'))).not.toMatchObject({ record: { consent_ref: expect.anything() } });
  });

  it('an old record without a funding claim is never released', async () => {
    const m = await load();
    await stamp(m, 's1', 'Gmail Personal', undefined);
    await hook(m, 's1');
    await drain(m, 's1');
    await connect(m);
    expect((await release(m)).filter((r) => r.outcome === 'released')).toEqual([]);
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });

  it('a stopped session is never released', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    await m.stop.writeStop(keyOf(m, 's1'), 'consent_revoked', 's1');
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'stopped' }]);
    await drain(m, 's1');
    expect(posts()).toEqual([]);
  });

  it('a hold reason without a releaser is left alone', async () => {
    const m = await load();
    h.be.policy = { status: 500, body: {} };
    await stamp(m, 'unresolved', 'Gmail Personal', 'subscription');
    await hook(m, 'unresolved');
    await drain(m, 'unresolved');
    expect((await m.st.readStatus('unresolved'))!.holds?.session?.reason).toBe('classification_unresolved');
    await connect(m);
    expect(await release(m)).toEqual([]);
    expect(m.release.releasableHoldReasons()).toEqual([HELD]);
  });

  it('the reasons option narrows the run', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    expect(await release(m, { reasons: ['classification_unresolved'] })).toEqual([]);
    expect(await release(m, { reasons: [HELD] })).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
  });

  // @case add-codemie-proxy-analytics-resend_TC_001
  it('resend releases a session held in the consented folder, and one held in a sub-folder of it', async () => {
    const m = await load();
    const sub = join(work, 'sub');
    mkdirSync(sub);
    await heldPersonal(m, 's1', work);
    await heldPersonal(m, 's2', sub);
    await connect(m);

    expect(await release(m)).toEqual(
      expect.arrayContaining([
        { sessionId: 's1', reason: HELD, outcome: 'released' },
        { sessionId: 's2', reason: HELD, outcome: 'released' },
      ])
    );
    await drain(m, 's1');
    await drain(m, 's2');
    expect(posts().filter((p) => p.headers['X-CodeMie-Work-Consent'] === 'explicit-folder').length).toBe(2);
  });

  // @case add-codemie-proxy-analytics-resend_TC_002
  it('consent grant --all releases both a folder-stored session and a legacy session recorded before session_folder existed', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await heldPersonal(m, 's2');
    const r = JSON.parse(readFileSync(recordFile(m, 's2'), 'utf-8'));
    delete r.session_folder;
    writeFileSync(recordFile(m, 's2'), JSON.stringify(r));

    await m.seed.connectAllFolders({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity });
    expect(await release(m)).toEqual(
      expect.arrayContaining([
        { sessionId: 's1', reason: HELD, outcome: 'released' },
        { sessionId: 's2', reason: HELD, outcome: 'released' },
      ])
    );
  });

  // @case add-codemie-proxy-analytics-resend_TC_003
  it("a reason with no releaser, a stopped session, and another account's session are all left untouched by resend", async () => {
    const m = await load();
    h.be.policy = { status: 500, body: {} };
    await stamp(m, 'a', 'Gmail Personal', 'subscription');
    await hook(m, 'a');
    await drain(m, 'a');
    expect((await m.st.readStatus('a'))!.holds?.session?.reason).toBe('classification_unresolved');
    // The failed probe above put the shared per-namespace policy cache into a 5-minute backoff (policy-cache.ts
    // BACKOFF_MS): a real fetch is skipped while it holds, so without clearing it 'b'/'c' would reuse the same
    // unresolved state regardless of the mock policy below. Drop the cache file to force a fresh probe for them.
    for (const f of readdirSync(m.rec.evidenceDir())) if (f.endsWith('.policy.json')) rmSync(join(m.rec.evidenceDir(), f));
    h.be.policy = { status: 200, body: { organizations: ['corp'], version: 'v1', publication_contracts: ['1'] } }; // restore so 'b'/'c' hold on work consent, not on the unavailable policy

    await heldPersonal(m, 'b');
    await m.stop.writeStop(keyOf(m, 'b'), 'consent_revoked', 'b');

    await heldPersonal(m, 'c');
    const other = { ...identity(m), owner_hash: 'f'.repeat(64) };

    await connect(m);
    const results = await release(m);
    expect(results.find((res) => res.sessionId === 'a')).toBeUndefined(); // no releaser for this hold reason: left out entirely
    expect(results).toEqual(expect.arrayContaining([{ sessionId: 'b', reason: HELD, outcome: 'stopped' }]));
    expect(await m.release.releaseHeldSessions(other)).toEqual(
      expect.arrayContaining([{ sessionId: 'c', reason: HELD, outcome: 'kept', detail: 'not_eligible' }])
    );
    await drain(m, 'a');
    await drain(m, 'b');
    expect(posts()).toEqual([]);
  });

  // @case add-codemie-proxy-analytics-resend_TC_004
  it('a second resend run after release makes no further writes to the record', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    const before = readFileSync(recordFile(m, 's1'), 'utf-8');

    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    expect(readFileSync(recordFile(m, 's1'), 'utf-8')).toBe(before);
  });

  // @case add-codemie-proxy-analytics-resend_TC_006
  it('a release never logs the session folder', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    const { logger } = (await import('@/utils/logger.js')) as unknown as { logger: Record<string, ReturnType<typeof vi.fn>> };

    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    await drain(m, 's1');

    expect(Object.values(posts()[0].headers).join(' ')).not.toContain(work);
    const loggedArgs = [...logger.debug.mock.calls, ...logger.info.mock.calls].flat().map((a) => JSON.stringify(a)).join(' ');
    expect(loggedArgs).not.toContain(work);
  });

  // @case add-codemie-proxy-analytics-resend_TC_009
  it('releaseHoldLocked also honors the reasons filter directly, not just releaseHeldSessions', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    expect(await m.release.releaseHoldLocked('s1', identity(m), { reasons: ['classification_unresolved'] })).toBeUndefined();
    expect(await m.release.releaseHoldLocked('s1', identity(m), { reasons: [HELD] })).toEqual({ sessionId: 's1', reason: HELD, outcome: 'released' });
  });
});
