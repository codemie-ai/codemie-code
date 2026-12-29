/**
 * EPMCDME-16776 R2 / AC9: hook events of a login whose owner cannot be resolved yet are held durably (bound to that exact
 * login) and replayed by the daemon tick once the owner resolves, with NO new hook. Real: OtlpAgentAdapter hook flow,
 * resolveHookCredentials, withVerifiedOwner, stampEvidence, owner-pending store, OtlpInterceptor tick, spool append,
 * record-store, forwarderIdentity. Mocked: stored-login resolution, daemon state, `/v1/user`, processSessionTick (no HTTP).
 * @group unit
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const backendPolicy = new BackendPolicy();
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const m = vi.hoisted(() => ({
  stored: undefined as unknown as import('@/providers/plugins/sso/auth/types.js').SSOAuth | null | undefined,
  record: undefined as unknown,
  userInfo: vi.fn(),
  tick: vi.fn(),
}));

vi.mock('@/utils/processes.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/processes.js')>()),
  detectGitBranch: async () => 'main',
  detectGitRemoteRepo: async () => 'org/repo',
  getRawGitOrigin: async () => 'https://git.example.com/org/repo.git',
}));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    getActiveProfileName: async () => 'work',
    analyticsProjectOf: async () => undefined,
    load: async () => ({ codeMieProject: 'proj-at-hook-time' }),
    hasLocalConfig: async () => false,
    resolveProjectOrigin: async () => 'none',
    isLocalProfile: async () => false,
  },
}));
vi.mock('@/utils/cli-updater.js', () => ({ getCurrentCliVersion: async () => '1.0.0' }));
vi.mock('../../session-project-pin.js', () => ({
  readPinnedProjectName: async () => undefined,
  pinProjectName: async (_s: string, p: string) => ({ project: p }),
}));
vi.mock('../../identity-resolver.js', async (orig) => ({
  ...(await orig<typeof import('../../identity-resolver.js')>()),
  // the git/OS/config tiers: must never reach a replayed event
  resolveIdentity: async () => ({ developerName: 'git-person@elsewhere.example', identitySource: 'git' }),
}));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: async () => ({ syncCodeMieUrl: 'https://sync.example.com' }),
  isDaemonAlive: async () => true,
  readConnectionRecord: async () => m.record,
}));
vi.mock('@/providers/plugins/sso/auth/index.js', async (orig) => ({
  ...(await orig<typeof import('@/providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuthForUrl: async () => m.stored ?? null,
}));
vi.mock('@/providers/core/codemie-auth-helpers.js', async (orig) => ({
  ...(await orig<object>()),
  fetchCodeMieUserInfo: m.userInfo,
}));
vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/auth-state.js', () => ({
  areCredentialsStale: () => false,
  clearCredentialsStale: vi.fn(),
  markCredentialsStale: vi.fn(),
  resolveFreshCredentials: async () => m.stored,
}));
vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/tick-processor.js', () => ({ processSessionTick: m.tick, applyConsentRefusals: async () => 0, applyStoredDestinationRefusals: async () => 0 }));

const { OtlpAgentAdapter } = await import('../../OtlpAgentAdapter.js');
const { OtlpPlugin } = await import('@/providers/plugins/sso/proxy/plugins/otlp.plugin.js');
const { OWNER_LOOKUP_COOLDOWN_MS } = await import('@/providers/core/credential-owner.js');
const { pendingOwnerDir, OWNER_PENDING_MAX_BYTES, enqueuePendingOwner, listPendingOwnerEntries, fpDirName } = await import('../owner-pending.js');
const { heldRetentionMs } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.js');
const { streamFile } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
const { forwarderIdentity } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-io.js');
const { readStatus } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
const { readRecord, recordKey } = await import('../record-store.js');
const { apiIdentity, ownerHash } = await import('../api-identity.js');
const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');

const API = 'https://codemie.example.com/code-assistant-api';
const SESSION = 'sess-r2';
const login = (cookie: string, apiUrl = API) => toSSOAuth({ type: 'cookie', record: { cookies: { _oauth2_proxy: cookie }, apiUrl } }, apiUrl);
const user = (email: string) => ({ userId: 'u', name: 'n', username: 'x', email, applications: [], applications_admin: [] });

class HookAdapter extends OtlpAgentAdapter<{ cwd: string; payload: Record<string, unknown>[] }> {
  readonly name = 'claude-code-otlp';
  finalized: boolean[] = [];
  withFinalize = true; // a cursor-less handler returns no finalize: only then does prepareForward build an evidenceLoss report
  protected parseHookInput(raw: string) { return JSON.parse(raw); }
  protected extractHookContext(i: { cwd: string }) {
    return { cwd: i.cwd, sessionId: SESSION, evidenceInputs: { routing: { routed: false, routing_proof: 'unproven' as const } } };
  }
  protected async isTracked() { return true; }
  protected async evaluate(i: { payload: Record<string, unknown>[] }) {
    return {
      decision: 'forward' as const, payload: i.payload,
      ...(this.withFinalize ? { finalize: async (ok: boolean) => { this.finalized.push(ok); } } : {}),
    };
  }
  protected async resolveAgentFields() { return {}; }
  protected resolveEventType() { return 'fake.event'; }
  protected buildEventId(_e: Record<string, unknown>, p: Record<string, unknown>) { return `id-${String(p['n'])}`; }
}

let home = '';
const priorHome = process.env.CODEMIE_HOME;
const sent = vi.fn();
const deps = { policy: backendPolicy, ensureOtlpProxy: async () => undefined, forwardOtlpEventsToSpool: async (...a: unknown[]) => { sent(...a); return true; } };
const hook = (a: HookAdapter, n = 1) =>
  a.processOtlpEvent(JSON.stringify({ cwd: home, payload: [{ session_id: SESSION, n, timestamp: '2026-11-03T10:00:00.000Z' }] }), deps as never);
const pendingFiles = () => (existsSync(pendingOwnerDir()) ? readdirSync(pendingOwnerDir()).flatMap((d) => readdirSync(join(pendingOwnerDir(), d)).map((f) => join(pendingOwnerDir(), d, f))) : []);
const daemon = () => {
  const snapshot = m.stored; // the interceptor's refresher snapshot at daemon start
  return new OtlpPlugin().createInterceptor({
    credentialRefresher: { get: () => snapshot },
    config: { targetApiUrl: API },
  } as never) as unknown as { tick: () => Promise<void> };
};
const spooled = () => (existsSync(streamFile(SESSION, 'hooks')) ? readFileSync(streamFile(SESSION, 'hooks'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'r2-'));
  process.env.CODEMIE_HOME = home;
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  m.userInfo.mockReset();
  m.tick.mockReset().mockResolvedValue(undefined);
  sent.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  if (priorHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = priorHome;
  delete process.env.CODEMIE_PROJECT;
  rmSync(home, { recursive: true, force: true });
});

describe('hook -> lookup failure -> durable hold -> recovery without a new hook', () => {
  it('holds the event, then the daemon tick delivers it under the verified owner', async () => {
    process.env.CODEMIE_PROJECT = 'proj-at-hook-time';
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValueOnce(new Error('ECONNRESET'));
    const adapter = new HookAdapter();
    await hook(adapter);

    // held: nothing went to the daemon, source acknowledged (finalize(true)), no secret on disk
    expect(sent).not.toHaveBeenCalled();
    expect(adapter.finalized).toEqual([true]);
    expect(pendingFiles()).toHaveLength(1);
    expect(readFileSync(pendingFiles()[0], 'utf8')).not.toContain('cookie-A');
    expect(spooled()).toHaveLength(0);

    // a tick while the backend is still down changes nothing and sends nothing
    const d = daemon();
    m.userInfo.mockRejectedValue(new Error('still down'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await d.tick();
    expect(spooled()).toHaveLength(0);
    expect(pendingFiles()).toHaveLength(1);

    // backend recovers; NO new hook; the environment has changed since the hook ran
    process.env.CODEMIE_PROJECT = 'changed-later';
    m.userInfo.mockResolvedValue(user('Dev.A@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await d.tick();

    const lines = spooled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ agentName: 'claude-code-otlp', evidence_v: 1 });
    const event = JSON.parse(lines[0].hookEvent);
    expect(event).toMatchObject({
      event_id: 'id-1', timestamp: '2026-11-03T10:00:00.000Z', // original id/timestamp
      codemie_project_name: 'proj-at-hook-time', // hook-time facts, not re-read
      user_email: 'dev.a@example.com'.replace('dev.a', 'Dev.A'), developer_name: 'Dev.A@example.com', identity_source: 'jwt',
    });
    expect(JSON.stringify(event)).not.toContain('git-person@elsewhere.example');
    expect(pendingFiles()).toHaveLength(0);

    // the next tick walks the replayed session; the forwarder's own key finds the record the replay created
    await d.tick();
    expect(m.tick).toHaveBeenCalledWith(SESSION, expect.anything());
    const creds = m.tick.mock.calls.filter(([sid]) => sid === SESSION).at(-1)![1];
    const id = forwarderIdentity(creds)!;
    expect(id.owner_hash).toBe(ownerHash('dev.a@example.com'));
    expect(await readRecord(recordKey(id.api_identity, id.owner_hash, SESSION))).toMatchObject({
      kind: 'existing', record: { project: 'proj-at-hook-time', owner_hash: id.owner_hash },
    });

    // idempotent: further ticks add nothing
    await d.tick();
    expect(spooled()).toHaveLength(1);
  });

  it('a leftover .done (crash after append) is never replayed again', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValueOnce(new Error('down'));
    await hook(new HookAdapter());
    const [file] = pendingFiles();
    writeFileSync(file.replace(/\.json$/, '.done'), readFileSync(file));
    rmSync(file);

    m.userInfo.mockResolvedValue(user('a@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await daemon().tick();
    expect(spooled()).toHaveLength(0);
    expect(pendingFiles()).toHaveLength(0);
  });
});

describe('isolation', () => {
  it('account switch: B resolving never replays A\'s held events', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValueOnce(new Error('down'));
    await hook(new HookAdapter());

    m.stored = login('cookie-B');
    m.userInfo.mockResolvedValue(user('b@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await daemon().tick();

    expect(spooled()).toHaveLength(0);
    expect(await readRecord(recordKey(apiIdentity(API), ownerHash('b@example.com'), SESSION))).toBeUndefined();
    expect(pendingFiles()).toHaveLength(1); // still waiting for A's exact login

    // A's exact login resolves later: only then does it replay, under A
    m.stored = login('cookie-A');
    m.userInfo.mockResolvedValue(user('a@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await daemon().tick();
    expect(spooled()).toHaveLength(1);
    expect(await readRecord(recordKey(apiIdentity(API), ownerHash('a@example.com'), SESSION))).toBeDefined();
    expect(await readRecord(recordKey(apiIdentity(API), ownerHash('b@example.com'), SESSION))).toBeUndefined();
  });

  it('an entry whose event carries a foreign session id is never replayed (same guard as the normal hook path)', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValueOnce(new Error('down'));
    await hook(new HookAdapter());
    const file = pendingFiles()[0];
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    entry.events[0].session_id = 'some-other-session';
    writeFileSync(file, JSON.stringify(entry));

    m.userInfo.mockResolvedValue(user('a@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await daemon().tick();
    expect(spooled()).toHaveLength(0);
    expect(pendingFiles()).toHaveLength(1); // left to expire, never spooled
  });

  it('another environment\'s login cannot replay it', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValueOnce(new Error('down'));
    await hook(new HookAdapter());

    m.stored = login('cookie-A', 'https://other.example.com/code-assistant-api');
    m.userInfo.mockResolvedValue(user('a@example.com'));
    later(OWNER_LOOKUP_COOLDOWN_MS + 1);
    await daemon().tick();
    expect(spooled()).toHaveLength(0);
    expect(pendingFiles()).toHaveLength(1);
  });
});

describe('finite retention across restarts', () => {
  it('expires only the aged entry with a visible loss; a later arrival gets its own window', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValue(new Error('down'));
    await hook(new HookAdapter(), 1);

    later(heldRetentionMs() - 60_000);
    await hook(new HookAdapter(), 2); // second entry, younger
    expect(pendingFiles()).toHaveLength(2);

    later(120_000); // first is now past the window; a fresh daemon instance (restart) sweeps
    await daemon().tick();
    expect(pendingFiles()).toHaveLength(1);
    expect(JSON.parse(readFileSync(pendingFiles()[0], 'utf8')).events[0].event_id).toBe('id-2');
    expect((await readStatus(SESSION))?.stampLoss).toMatchObject({ reason: 'owner_unresolved_expired', events: 1 });
    expect(spooled()).toHaveLength(0);
  });
});

describe('finite retention without any usable login', () => {
  it('no stored and no refreshed credentials: the early tick path still expires the aged entry; the younger one stays', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockRejectedValue(new Error('down'));
    await hook(new HookAdapter(), 1);
    later(heldRetentionMs() - 60_000);
    await hook(new HookAdapter(), 2);
    expect(pendingFiles()).toHaveLength(2);

    m.stored = null; // logged out: the interceptor snapshot and the store refresh both yield nothing
    later(120_000);
    await daemon().tick();

    expect(pendingFiles()).toHaveLength(1);
    expect(JSON.parse(readFileSync(pendingFiles()[0], 'utf8')).events[0].event_id).toBe('id-2');
    expect((await readStatus(SESSION))?.stampLoss).toMatchObject({ reason: 'owner_unresolved_expired', events: 1 });
    expect(m.tick).not.toHaveBeenCalled();
    expect(spooled()).toHaveLength(0);
  });
});

describe('hold cannot be stored: the source is never acknowledged', () => {
  const failures: Record<string, () => void> = {
    // a filler as large as the whole budget, in another login's directory
    'queue over OWNER_PENDING_MAX_BYTES': () => {
      mkdirSync(join(pendingOwnerDir(), 'filler'), { recursive: true });
      const filler = join(pendingOwnerDir(), 'filler', '1800000000000-0000000000000000.json');
      writeFileSync(filler, '');
      truncateSync(filler, OWNER_PENDING_MAX_BYTES);
    },
    // a plain file where the queue directory belongs: mkdir fails deterministically
    'write failure': () => {
      mkdirSync(join(pendingOwnerDir(), '..'), { recursive: true });
      writeFileSync(pendingOwnerDir(), 'not a directory');
    },
  };
  const entries = () => (statSync(pendingOwnerDir()).isDirectory() ? readdirSync(pendingOwnerDir(), { recursive: true }).length : -1);

  describe.each(Object.keys(failures))('%s', (kind) => {
    beforeEach(() => {
      failures[kind]();
      m.stored = login('cookie-A');
      m.userInfo.mockRejectedValue(new Error('down'));
    });

    it('cursor-based handler: finalize(false), no new durable entry, nothing sent', async () => {
      const before = entries();
      const adapter = new HookAdapter();
      await hook(adapter);
      expect(adapter.finalized).toEqual([false]);
      expect(entries()).toBe(before);
      expect(sent).not.toHaveBeenCalled();
    });

    it('handler without finalize: only a loss report is sent (no events), no new durable entry', async () => {
      const before = entries();
      const adapter = new HookAdapter();
      adapter.withFinalize = false;
      await hook(adapter);
      expect(adapter.finalized).toEqual([]);
      expect(entries()).toBe(before);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledWith([], 'claude-code-otlp', { evidenceLoss: expect.objectContaining({ sessionId: SESSION, events: 1 }) });
    });
  });
});

describe('unchanged paths', () => {
  it('a resolvable owner still goes the normal way and holds nothing', async () => {
    m.stored = login('cookie-A');
    m.userInfo.mockResolvedValue(user('a@example.com'));
    await hook(new HookAdapter());
    expect(sent).toHaveBeenCalledTimes(1);
    expect(pendingFiles()).toHaveLength(0);
  });

  it('no credentials at all, with a connection record and no stored destination: no hold, previous loss report', async () => {
    m.stored = null;
    m.record = { version: 1, profile: 'work', updatedAt: 'x' };
    try {
      await hook(new HookAdapter());
    } finally {
      m.record = undefined;
    }
    expect(pendingFiles()).toHaveLength(0);
    expect(sent).not.toHaveBeenCalled(); // fail-closed as before: nothing delivered, nothing held without a login
  });

  it('no credentials, with neither a connection record nor a stored destination: nothing delivered, the batch is held', async () => {
    m.stored = null;
    await hook(new HookAdapter());
    expect(pendingFiles()).toHaveLength(1);
    expect(sent).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(pendingFiles()[0], 'utf8'))).not.toHaveProperty('owner');
  });

  it('no credentials, stored background destination: the held entry records its owner, the folder name stays the segment (EPMCDME-18451)', async () => {
    m.stored = null;
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const destination = { project: 'Stored-P', environmentUrl: API, owner: 'u1@example.test', source: 'background' as const };
    await writeStoredDestination({ project: destination.project, environmentUrl: API, owner: destination.owner, loginUrl: 'https://codemie.example.com' });
    await new HookAdapter().processOtlpEvent(
      JSON.stringify({ cwd: home, payload: [{ session_id: SESSION, n: 1, timestamp: '2026-11-03T10:00:00.000Z' }] }),
      { ...deps, destination } as never
    );
    const files = pendingFiles();
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(files[0], 'utf8'))).toMatchObject({ owner: 'u1@example.test' });
    expect(basename(dirname(files[0]))).toBe(fpDirName(spoolSegment(destination)));
    expect(files[0]).not.toContain('u1@example.test');
  });
});

describe('listPendingOwnerEntries', () => {
  const entry = (fp: string, session_id: string) => ({
    fp, agentName: 'claude-code-otlp', api_identity: 'api', session_id,
    fields: { project: 'P', project_source: 'profile' } as never, events: [{ n: 1 }],
  });

  it('answers nothing without a queue', async () => {
    expect(await listPendingOwnerEntries()).toEqual([]);
  });

  it('answers every readable entry with the folder it is held under, skipping unreadable files', async () => {
    const fpA = 'a'.repeat(40);
    const fpB = 'dest-' + 'b'.repeat(32);
    expect(await enqueuePendingOwner(entry(fpA, 's1'))).toBe(true);
    expect(await enqueuePendingOwner(entry(fpB, 's2'))).toBe(true);
    mkdirSync(join(pendingOwnerDir(), fpDirName(fpB)), { recursive: true });
    writeFileSync(join(pendingOwnerDir(), fpDirName(fpB), '1800000000000-0123456789abcdef.json'), '{not json');
    const listed = await listPendingOwnerEntries();
    expect(listed.map((e) => [e.session_id, e.binding]).sort()).toEqual([['s1', fpDirName(fpA)], ['s2', fpDirName(fpB)]]);
    expect(listed.find((e) => e.session_id === 's1')?.fields.project).toBe('P');
  });
});
