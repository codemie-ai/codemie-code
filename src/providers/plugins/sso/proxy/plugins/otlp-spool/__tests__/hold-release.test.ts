/**
 * `releaseHeldSessions` options for `codemie proxy analytics resend`: a dry run returns the releaser's own verdicts with
 * the project and folder of each record and writes nothing; `sessionIds` limits a run to the sessions named. Real
 * stampEvidence, consent store, record store and tick over a temp CODEMIE_HOME; only the network, the daemon state,
 * credentials and config/git lookups are faked.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '../../../../auth/selection.js';
import type { SSOAuth } from '../../../../auth/types.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({ fetch: vi.fn(), creds: undefined as unknown }));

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
    load: async () => ({ name: 'p', codeMieProject: 'proj-orig' }),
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
const HELD = 'work_consent_required';
let home: string;
let work: string;

async function load() {
  vi.resetModules();
  return {
    rec: await import('@/agents/core/evidence/record-store.js'),
    stamp: await import('@/agents/core/evidence/stamp.js'),
    seed: await import('@/agents/core/evidence/__tests__/work-consent-seed.js'),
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
const connect = (m: M) =>
  m.seed.connectFolder({ owner_hash: identity(m).owner_hash, api_identity: identity(m).api_identity, project: 'proj-orig' }, work);

const heldPersonal = async (m: M, sid: string) => {
  await m.stamp.stampEvidence(
    { cwd: work, sessionId: sid },
    { organization: 'Gmail Personal', routing: { routed: false, routing_proof: 'proven' }, funding_route: 'subscription', collection_generation: 0 }
  );
  await m.io.appendSpool(
    sid,
    'hooks',
    JSON.stringify({
      agentName: 'claude-code-otlp',
      hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: sid, codemie_project_name: 'proj-orig' }),
      evidence_v: 1,
    }) + '\n',
    ['proj-orig']
  );
  await m.tick.processSessionTick(sid, credentials());
  expect((await m.st.readStatus(sid))!.holds?.session?.reason).toBe(HELD);
};

/** Every file under `dir` with its size, modification time and content: any write shows up as a difference. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else out[p] = `${statSync(p).mtimeMs}:${readFileSync(p, 'base64')}`;
    }
  };
  walk(dir);
  return out;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hold-release-'));
  work = join(home, 'work');
  mkdirSync(work);
  for (const k of ENV) saved[k] = process.env[k];
  for (const k of ['CODEMIE_PROJECT', 'CLAUDE_PROJECT_DIR', 'CODEMIE_SESSION_ID']) delete process.env[k];
  process.env.CODEMIE_HOME = home;
  process.env.OTLP_SEND_MAX_ATTEMPTS = '0';
  h.creds = toSSOAuth(
    { type: 'cookie', record: { cookies: { codemie_access_token: jwt('dev@example.com') }, apiUrl: 'https://analytics.example.com' } } as Parameters<typeof toSSOAuth>[0],
    'https://analytics.example.com'
  );
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string, init: RequestInit) =>
    init.method === 'GET' && String(url).endsWith('/classification-policy')
      ? json(200, { organizations: ['corp'], version: 'v1', publication_contracts: ['1'] })
      : json(200, {}, { 'X-CodeMie-Publication-Contract': '1', 'X-CodeMie-Destination': 'project', 'X-CodeMie-Bound-Project': 'proj-orig' })
  );
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(home, { recursive: true, force: true });
});

describe('releaseHeldSessions: dry run', () => {
  it('returns the releaser\'s verdicts with the project and folder of each record and writes nothing', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await heldPersonal(m, 's2');
    await connect(m);
    const before = snapshot(home);

    const results = await m.release.releaseHeldSessions(identity(m), { dryRun: true });

    const folder = realpathSync.native(work);
    expect(results).toEqual([
      { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-orig', folder },
      { sessionId: 's2', reason: HELD, outcome: 'released', project: 'proj-orig', folder },
    ]);
    expect(snapshot(home)).toEqual(before);
    expect(await m.rec.readRecord(keyOf(m, 's1'))).not.toMatchObject({ record: { consent_ref: expect.anything() } });
  });

  it('a session it cannot release yet: kept, with its project and folder', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    expect(await m.release.releaseHeldSessions(identity(m), { dryRun: true })).toEqual([
      { sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'no_consent', project: 'proj-orig', folder: realpathSync.native(work) },
    ]);
  });

  it('a record that cannot be read under this account: no project or folder', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    const other = { ...identity(m), owner_hash: 'f'.repeat(64) };
    expect(await m.release.releaseHeldSessions(other, { dryRun: true })).toEqual([
      { sessionId: 's1', reason: HELD, outcome: 'kept', detail: 'not_eligible' },
    ]);
  });
});

describe('releaseHeldSessions: sessionIds', () => {
  it('limits the run to the sessions named; the others stay held', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await heldPersonal(m, 's2');
    await connect(m);

    expect(await m.release.releaseHeldSessions(identity(m), { sessionIds: ['s2'] })).toEqual([
      { sessionId: 's2', reason: HELD, outcome: 'released' },
    ]);
    expect(await m.rec.readRecord(keyOf(m, 's1'))).not.toMatchObject({ record: { consent_ref: expect.anything() } });
    expect(await m.rec.readRecord(keyOf(m, 's2'))).toMatchObject({ record: { consent_ref: expect.any(String) } });
  });

  it('an empty list releases nothing', async () => {
    const m = await load();
    await heldPersonal(m, 's1');
    await connect(m);
    expect(await m.release.releaseHeldSessions(identity(m), { sessionIds: [] })).toEqual([]);
  });
});
