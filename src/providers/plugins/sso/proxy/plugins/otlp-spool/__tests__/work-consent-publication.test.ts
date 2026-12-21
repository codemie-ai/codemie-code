/**
 * EPMCDME-17142: native Claude publishes a session outside CodeMie with confirmed subscription funding only
 * under explicit consent grant. Real stampEvidence, consent store, record store, tick and forwarder over a temp
 * CODEMIE_HOME; only the network (fetch), the daemon state, credentials and config/git lookups are faked. The assertion is
 * on the analytics POSTs the real forwarder makes (policy GETs are allowed), never on a UI.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  creds: undefined as unknown,
  cfg: { project: 'proj-orig' as string | undefined },
  be: {
    policy: { status: 200, body: { organizations: [], version: 'v1', publication_contracts: ['1'] } as unknown },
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
/** Stamps a session; with `org` the record carries the organization name a CLI version that still read it recorded. */
const stamp = async (m: M, sid: string, org: string | undefined, funding: Funding) => {
  const stamped = await m.stamp.stampEvidence(
    { cwd: work, sessionId: sid },
    {
      routing: { routed: false, routing_proof: 'proven' },
      ...(funding ? { funding_route: funding } : {}),
      collection_generation: 0,
    }
  );
  if (org) {
    const file = join(m.rec.evidenceDir(), `${keyOf(m, sid)}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf-8')), organization: org }));
  }
  return stamped;
};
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
  h.be.policy = { status: 200, body: { organizations: [], version: 'v1', publication_contracts: ['1'] } };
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

describe('subscription sessions need explicit work consent to publish', () => {
  it.each([
    ['a record with an organization', 'Gmail Personal'],
    ['a record without one', undefined],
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
    ['a record with an organization', 'Gmail Personal'],
    ['a record without one', undefined],
  ])('positive control, %s with the folder connected before the session: it reaches the consented project', async (_n, org) => {
    const m = await load();
    await connect(m);
    expect(await stamp(m, 's1', org, 'subscription')).toMatchObject({ ok: true, record: { consent_ref: expect.any(String) } });
    await hook(m, 's1');
    await drain(m, 's1');

    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers).toMatchObject({
      'X-CodeMie-Work-Consent': 'explicit-folder',
      'X-CodeMie-Project': 'proj-orig',
      'X-CodeMie-Subscription-Type': 'unknown',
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
        { routing: { routed: false, routing_proof: 'proven' }, funding_route: 'subscription', collection_generation: 0 }
      )
    ).toMatchObject({ ok: true, record: { consent_ref: expect.any(String) } });
    await hook(m, 's1');
    await drain(m, 's1');

    expect(posts().length).toBeGreaterThan(0);
    expect(posts()[0].headers).toMatchObject({
      'X-CodeMie-Work-Consent': 'explicit-folder',
      'X-CodeMie-Project': 'proj-orig',
      'X-CodeMie-Subscription-Type': 'unknown',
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

  it('a session without a subscription claim needs no consent', async () => {
    const m = await load();
    await stamp(m, 'unk', undefined, 'unknown');
    await stamp(m, 'old', undefined, undefined); // evidence without a funding claim never confirms a subscription
    for (const sid of ['unk', 'old']) {
      await hook(m, sid);
      await drain(m, sid);
    }
    expect(posts().length).toBe(2);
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

  it.each([
    ['with an organization', 'Gmail Personal'],
    ['without one', undefined],
  ])('a record %s while the policy endpoint fails: no notice, a stored "no" deletes nothing, and it asks for the consent once the endpoint answers', async (_n, org) => {
    const m = await load();
    const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      h.be.policy = { status: 500, body: {} };
      await stamp(m, 's1', org, 'subscription');
      await hook(m, 's1');
      await drain(m, 's1');
      const key = keyOf(m, 's1');
      expect((await m.st.readStatus('s1'))!.holds?.session?.reason).toBe('classification_unresolved');
      expect(await m.stop.takeNotice(key)).toBeUndefined();

      const size = hooksSize('s1');
      await writeAnswer({ ...identity(m), project: 'proj-orig' }, 'no');
      expect(await m.tick.applyConsentRefusals(credentials(), undefined)).toBe(0);
      expect(hooksSize('s1')).toBe(size);
      expect(await m.stop.isStopped(key)).toBe(false);

      h.be.policy = { status: 200, body: { organizations: [], version: 'v1', publication_contracts: ['1'] } };
      vi.setSystemTime(Date.now() + 6 * 60_000); // past the policy refresh backoff
      await drain(m, 's1');
      expect((await m.st.readStatus('s1'))!.holds?.session?.reason).toBe('work_consent_required');
      expect(await m.stop.takeNotice(key)).toBe('work_consent_required');
      expect(posts()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a confirmed-subscription record cannot reach the old-backend or persisted legacy path', () => {
  const legacyBackend = () => { h.be.policy = { status: 404, body: {} }; }; // authenticated 404 = genuinely old endpoint
  const persistLegacyMode = async (m: M, sid: string) =>
    m.st.writeStatus(sid, { ...m.st.createStatus(), sendMode: 'legacy' });
  const expectHeldWithoutNotice = async (m: M, sid: string) => {
    expect((await m.st.readStatus(sid))!.holds?.session?.reason).toBe('classification_unresolved');
    expect(await m.stop.takeNotice(keyOf(m, sid))).toBeUndefined();
  };
  const earlierImplementationRecord = async (m: M, sid: string, org?: string) =>
    m.rec.createOrRead(keyOf(m, sid), {
      session_id: sid, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', ...(org ? { organization: org } : {}),
      project: 'proj-orig', project_source: 'profile', api_identity: identity(m).api_identity, owner_hash: identity(m).owner_hash,
      funding_route: 'subscription', collection_generation: 0, // funding claim but no `negotiate_publication` marker
    });

  it.each([
    ['a record with an organization', 'Gmail Personal'],
    ['a record without one', undefined],
  ])('%s on a legacy backend with a persisted legacy sendMode: nothing is sent', async (_n, org) => {
    legacyBackend();
    const m = await load();
    await stamp(m, 's1', org, 'subscription');
    await persistLegacyMode(m, 's1');
    await hook(m, 's1');
    await drain(m, 's1');
    expect(posts()).toEqual([]);
    await expectHeldWithoutNotice(m, 's1');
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
    expect((await m.st.readStatus('s1'))!.holds?.session?.reason).toBe('publication_contract_unavailable');
  });
});

describe('codemie proxy analytics resend: held sessions are released once what held them is resolved', () => {
  const HELD = 'work_consent_required';
  const heldForConsent = async (m: M, sid: string, cwd = work) => {
    await m.stamp.stampEvidence(
      { cwd, sessionId: sid },
      { routing: { routed: false, routing_proof: 'proven' }, funding_route: 'subscription', collection_generation: 0 }
    );
    await hook(m, sid);
    await drain(m, sid);
    expect((await m.st.readStatus(sid))!.holds?.session?.reason).toBe(HELD);
  };
  const release = (m: M, options = {}) => m.release.releaseHeldSessions(identity(m), options);
  const recordFile = (m: M, sid: string) => join(m.rec.evidenceDir(), `${keyOf(m, sid)}.json`);

  it('a folder consent releases a session held in that folder; the next pass publishes all of it under the consent', async () => {
    const m = await load();
    await heldForConsent(m, 's1');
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

  it('a session held for consent waits unresolved while the policy has expired and the endpoint fails; the consent releases it once the endpoint answers', async () => {
    const m = await load();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
    try {
      await stamp(m, 'free', undefined, 'unknown'); // its tick reads the policy, two hours before the held session
      await hook(m, 'free');
      await drain(m, 'free');
      const sent = posts().length;
      later(2 * 60);
      await heldForConsent(m, 's1');

      h.be.policy = { status: 500, body: {} };
      later(22 * 60 + 10); // the policy is past its 24 hours, the hold is not
      await drain(m, 's1');
      expect((await m.st.readStatus('s1'))!.holds?.session?.reason).toBe('classification_unresolved');
      await connect(m);
      expect(await release(m)).toEqual([]);

      h.be.policy = { status: 200, body: { organizations: [], version: 'v1', publication_contracts: ['1'] } };
      later(6); // past the policy refresh backoff
      await drain(m, 's1');
      expect(posts().length).toBe(sent);
      expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
      await drain(m, 's1');
      expect(posts().length).toBeGreaterThan(sent);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session held inside the signed-in login\'s destination segment is released next to the root one (CR-018)', async () => {
    const m = await load();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { withSpoolSegment } = await import('../spool-paths.js');
    const { claimSessionDestination } = await import('../session-destination.js');
    const recorded = { project: 'proj-orig', environmentUrl: credentials().apiUrl, owner: 'dev@example.com' };
    const segment = spoolSegment(recorded);
    await heldForConsent(m, 's1');
    // A segment session is delivered to its recorded destination: the session proxy recorded it when it spooled it.
    await claimSessionDestination('s2', recorded);
    await withSpoolSegment(segment, () => heldForConsent(m, 's2'));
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
    await heldForConsent(m, 's1', sub);
    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
  });

  it('a consent on another folder, for another project, or under another account releases nothing', async () => {
    const m = await load();
    await heldForConsent(m, 's1');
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
    await heldForConsent(m, 's1');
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
    await heldForConsent(m, 's1');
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

  it('a session that was never held is not touched and gets no consent reference', async () => {
    const m = await load();
    await stamp(m, 'free', undefined, 'unknown');
    await hook(m, 'free');
    await connect(m);
    expect(await release(m)).toEqual([]);
    expect(await m.rec.readRecord(keyOf(m, 'free'))).not.toMatchObject({ record: { consent_ref: expect.anything() } });
  });

  it.each([
    ['no answer', undefined],
    ['a stored "no"', 'no' as const],
  ])('an old record without a funding claim is not released by the command, and the next tick sends it (%s)', async (_n, answer) => {
    const m = await load();
    await stamp(m, 's1', 'Gmail Personal', undefined);
    await hook(m, 's1');
    await m.st.writeStatus('s1', { ...(await m.st.readStatus('s1'))!, holds: { session: { reason: HELD, since: Date.now() } } }); // held by an earlier CLI
    await connect(m);
    expect(await release(m)).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'not_eligible' }]);
    if (answer) {
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity, project: 'proj-orig' }, answer);
      expect(await m.tick.applyConsentRefusals(credentials(), undefined)).toBe(0);
    }
    await drain(m, 's1');
    expect(posts().length).toBe(1);
    expect((await m.st.readStatus('s1'))!.holds).toBeUndefined();
  });

  it('a stopped session is never released', async () => {
    const m = await load();
    await heldForConsent(m, 's1');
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
    await heldForConsent(m, 's1');
    await connect(m);
    expect(await release(m, { reasons: ['classification_unresolved'] })).toEqual([]);
    expect(await release(m, { reasons: [HELD] })).toEqual([{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
  });
});
