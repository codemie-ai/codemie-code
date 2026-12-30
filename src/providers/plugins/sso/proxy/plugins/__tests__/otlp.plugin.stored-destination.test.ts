/**
 * The background daemon forwards with its login only while that login is usable for the stored background destination
 * (its environment and owner), and a background batch held for that destination is released once it is — not before.
 * Real: OtlpInterceptor tick, the stored destination, usableLoginFor, owner-pending store and replay, spool.
 * Mocked: the `/v1/user` call, the session tick (observed), the stored-credential refresh.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext } from '../types.js';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

const m = vi.hoisted(() => ({ userInfo: vi.fn(), tick: vi.fn(), refusals: vi.fn(), storedRefusals: vi.fn(), ingestRefusals: vi.fn(), stored: null as unknown, segSessions: [] as string[] }));

vi.mock('../otlp-spool/auth-state.js', () => ({
  areCredentialsStale: () => false,
  clearCredentialsStale: vi.fn(),
  markCredentialsStale: vi.fn(),
  resolveFreshCredentials: vi.fn(async () => m.stored),
}));
vi.mock('../otlp-spool/spool-paths.js', async (orig) => {
  const actual = await orig<typeof import('../otlp-spool/spool-paths.js')>();
  // One root session; a segment lists `m.segSessions` (empty by default).
  return { ...actual, listSessionIds: async () => (actual.currentSpoolSegment() ? m.segSessions : ['sess-root']) };
});
vi.mock('../otlp-spool/tick-processor.js', () => ({
  processSessionTick: m.tick,
  applyConsentRefusals: m.refusals,
  applyStoredDestinationRefusals: m.storedRefusals,
  applyIngestRefusals: m.ingestRefusals,
}));
vi.mock('@/providers/core/codemie-auth-helpers.js', async (orig) => ({
  ...(await orig<object>()),
  fetchCodeMieUserInfo: m.userInfo,
}));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const API = 'https://x-env.example.com/code-assistant-api';
const OTHER_API = 'https://other.example.com/code-assistant-api';
const STORED = { project: 'X-proj', environmentUrl: API, owner: 'a@example.com', loginUrl: 'https://x-env.example.com' };
const login = (cookie: string, apiUrl = API) => toSSOAuth({ type: 'cookie', record: { cookies: { _oauth2_proxy: cookie }, apiUrl } }, apiUrl);
const user = (email: string) => ({ userId: 'u', name: 'n', username: 'x', email, applications: [], applications_admin: [] });

let home = '';
const priorHome = process.env.CODEMIE_HOME;

async function daemonWith(creds: unknown, extra: Record<string, unknown> = {}) {
  const { OtlpPlugin } = await import('../otlp.plugin.js');
  const interceptor = new OtlpPlugin().createInterceptor({
    credentialRefresher: { get: () => creds },
    config: { targetApiUrl: API, syncApiUrl: API, syncCodeMieUrl: STORED.loginUrl, ...extra },
  } as unknown as PluginContext);
  return { tick: () => (interceptor as unknown as { tick: () => Promise<void> }).tick() };
}

async function storeX(): Promise<void> {
  const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
  await writeStoredDestination(STORED);
}

beforeEach(async () => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'otlp-stored-dest-'));
  process.env.CODEMIE_HOME = home;
  m.userInfo.mockReset().mockImplementation(async (_api: string, cookies: Record<string, string>) =>
    user(cookies._oauth2_proxy === 'A' ? 'a@example.com' : 'b@example.com'));
  m.tick.mockReset().mockResolvedValue(undefined);
  m.refusals.mockReset().mockResolvedValue(0);
  m.storedRefusals.mockReset().mockResolvedValue(0);
  m.ingestRefusals.mockReset().mockResolvedValue(0);
  m.stored = null;
  m.segSessions = [];
  const { useSpoolRoot, proxySpoolRoot } = await import('../otlp-spool/spool-paths.js');
  useSpoolRoot(proxySpoolRoot());
});
afterEach(() => {
  vi.useRealTimers();
  if (priorHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
});

describe('the background daemon\'s forwarding login and the stored destination', () => {
  it('forwards with a login of the stored environment and owner', async () => {
    await storeX();
    await (await daemonWith(login('A'))).tick();
    expect(m.tick).toHaveBeenCalledWith('sess-root', expect.anything(), { sender: expect.anything() });
  });

  it.each([
    ['another account on the stored environment', () => login('B')],
    ['the stored owner on another environment', () => login('A', OTHER_API)],
  ])('sends nothing with %s', async (_label, creds) => {
    await storeX();
    await (await daemonWith(creds())).tick();
    expect(m.tick).not.toHaveBeenCalled();
  });

  it('an ingest destination ticks its ingest segment (never the root) as the ingest sender with no login, even with a stored login present', async () => {
    const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/cli-analytics', receiverAssignsOwner: true });
    m.segSessions = ['sess-ingest'];
    await (await daemonWith(login('A'), { ingestIntake: true })).tick();
    expect(m.tick).toHaveBeenCalledWith('sess-ingest', undefined, {
      sender: expect.objectContaining({ kind: 'ingest', onAuthFailure: 'retry' }),
    });
    expect(m.tick).not.toHaveBeenCalledWith('sess-root', expect.anything(), expect.anything());
    expect(m.tick.mock.calls[0][2].sender).not.toHaveProperty('credentials');
    expect(m.userInfo).not.toHaveBeenCalled();
    expect(m.refusals).not.toHaveBeenCalled();
  });

  it('an ingest tick applies the record consent refusals in the ingest segment, before the walk', async () => {
    const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const record = { ingestUrl: 'https://ingest.example.com/cli-analytics', receiverAssignsOwner: true, consent: 'no' as const };
    await writeIngestDestination(record);
    m.segSessions = ['sess-ingest'];
    const order: string[] = [];
    m.ingestRefusals.mockImplementation(async () => { order.push('refusals'); return 0; });
    m.tick.mockImplementation(async () => { order.push('tick'); });
    await (await daemonWith(undefined, { ingestIntake: true })).tick();
    const { ingestSender } = await import('../otlp-spool/sender.js');
    expect(m.ingestRefusals).toHaveBeenCalledWith(expect.objectContaining(record), (await ingestSender(record as never)).segment);
    expect(order).toEqual(['refusals', 'tick']);
  });

  it('a daemon that is not the ingest one never takes the ingest branch, whatever the record says', async () => {
    const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/cli-analytics', receiverAssignsOwner: true });
    await (await daemonWith(login('A'))).tick();
    expect(m.ingestRefusals).not.toHaveBeenCalled();
    expect(m.tick).not.toHaveBeenCalledWith('sess-root', undefined, expect.objectContaining({ sender: expect.objectContaining({ kind: 'ingest' }) }));
  });

  it('sends nothing while the stored destination is unreadable', async () => {
    writeFileSync(join(home, 'background-destination.json'), '{broken');
    await (await daemonWith(login('A'))).tick();
    expect(m.tick).not.toHaveBeenCalled();
  });

  it('applies stored consent refusals with its forwarding login and own segment, before any session is ticked', async () => {
    await storeX();
    const order: string[] = [];
    m.refusals.mockImplementation(async () => { order.push('refusals'); return 0; });
    m.tick.mockImplementation(async () => { order.push('tick'); });
    await (await daemonWith(login('A'))).tick();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    expect(m.refusals).toHaveBeenCalledWith(expect.objectContaining({ apiUrl: API }), spoolSegment(STORED));
    expect(order).toEqual(['refusals', 'tick']);
  });

  it('without a usable login the refusals of the stored destination are still applied; a session proxy applies none', async () => {
    await storeX();
    await (await daemonWith(login('B'))).tick();
    expect(m.refusals).not.toHaveBeenCalled();
    expect(m.storedRefusals).toHaveBeenCalledTimes(1);
    expect(m.tick).not.toHaveBeenCalled();
    m.storedRefusals.mockClear();
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const sessionProxy = new OtlpPlugin().createInterceptor({
      credentials: login('A'),
      config: { targetApiUrl: API, analyticsDestination: { project: 'X-proj', environmentUrl: API, owner: 'a@example.com' } },
    } as unknown as PluginContext);
    await (sessionProxy as unknown as { tick: () => Promise<void> }).tick();
    expect(m.refusals).not.toHaveBeenCalled();
    expect(m.storedRefusals).not.toHaveBeenCalled();
  });

  it('with none stored forwards with its login as before', async () => {
    await (await daemonWith(login('B'))).tick();
    expect(m.tick).toHaveBeenCalledWith('sess-root', expect.anything(), { sender: expect.anything() });
  });

  it('a background batch held for the stored destination is released once the running daemon\'s login is usable, not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    await storeX();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { apiIdentity } = await import('@/agents/core/evidence/api-identity.js');
    const { enqueuePendingOwner, pendingOwnerDir } = await import('@/agents/core/evidence/owner-pending.js');
    const segment = spoolSegment(STORED);
    const SESSION = 'held-bg-1';
    expect(await enqueuePendingOwner({
      fp: segment,
      agentName: 'claude-code-otlp',
      api_identity: apiIdentity(API),
      session_id: SESSION,
      fields: {
        session_id: SESSION, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
        project: 'X-proj', project_source: 'profile', api_identity: apiIdentity(API), po: 'p',
      } as never,
      cwd: join(tmpdir(), 'folder'),
      project_at_cwd: 'X-proj',
      events: [{ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'X-proj', event_id: 'e1' }],
    })).toBe(true);
    const queued = (): number => readdirSync(pendingOwnerDir(), { recursive: true }).filter((f) => String(f).endsWith('.json')).length;
    const spooled = join(home, 'proxy', 'otlp-spool', segment, `${SESSION}.hooks.ndjson`);

    const daemon = await daemonWith(login('B'));
    m.stored = login('B');
    await daemon.tick();
    expect(queued()).toBe(1);
    expect(existsSync(spooled)).toBe(false);

    // The user signs in as the stored owner (`connect --profile`); the running daemon re-reads the store on its tick.
    const { CREDENTIAL_REFRESH_INTERVAL_MS } = await import('../credential-refresh.js');
    m.stored = login('A');
    vi.setSystemTime(Date.now() + CREDENTIAL_REFRESH_INTERVAL_MS + 1);
    await daemon.tick();
    expect(queued()).toBe(0);
    expect(existsSync(spooled)).toBe(true);
  });

  it('a batch held with no destination at all is sent to the destination connect saves, by the daemon that owns it', async () => {
    const { spoolSegment, NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const { enqueuePendingOwner, pendingOwnerDir } = await import('@/agents/core/evidence/owner-pending.js');
    const { readRecord, recordKey } = await import('@/agents/core/evidence/record-store.js');
    const SESSION = 'held-none-1';
    expect(await enqueuePendingOwner({
      fp: NO_DESTINATION_HOLD,
      agentName: 'claude-code-otlp',
      api_identity: '',
      session_id: SESSION,
      fields: {
        session_id: SESSION, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
        project: 'folder-proj', project_source: 'none', api_identity: '',
      } as never,
      cwd: join(tmpdir(), 'folder'),
      project_at_cwd: 'folder-proj',
      events: [{ type: 'agent.tool.end', session_id: SESSION, codemie_project_name: 'folder-proj', event_id: 'e1' }],
    })).toBe(true);
    const queued = (): number => readdirSync(pendingOwnerDir(), { recursive: true }).filter((f) => String(f).endsWith('.json')).length;
    const spooled = join(home, 'proxy', 'otlp-spool', spoolSegment(STORED), `${SESSION}.hooks.ndjson`);

    // Nothing stored yet: the batch stays held, whatever login the daemon has.
    await (await daemonWith(login('A'))).tick();
    expect(queued()).toBe(1);

    // Connect saves the destination; a daemon whose login is not its owner still sends nothing of it.
    await storeX();
    await (await daemonWith(login('B'))).tick();
    expect(queued()).toBe(1);
    expect(existsSync(spooled)).toBe(false);

    await (await daemonWith(login('A'))).tick();
    expect(queued()).toBe(0);
    expect(existsSync(spooled)).toBe(true);
    const line = JSON.parse(readFileSync(spooled, 'utf-8').trim()) as { hookEvent: string };
    expect(JSON.parse(line.hookEvent)).toMatchObject({ codemie_project_name: 'X-proj', user_email: 'a@example.com' });
    const found = await readRecord(recordKey(apiIdentity(API), ownerHash('a@example.com'), SESSION));
    expect(found).toMatchObject({ record: { project: 'X-proj', project_source: 'profile', po: 'p', api_identity: apiIdentity(API) } });
  });
});
