/**
 * Spool subdirectory per environment and owner: a proxy walks the spool root plus its own segment only, sends a
 * segment session to its recorded destination, and leaves every other segment alone but for idle removal.
 * Real spool files in a temp root; only the network and the daemon state are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SSOCredentials, JWTCredentials } from '../../../../../../core/types.js';

const readStateMock = vi.fn();
const fetchMock = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** No owner claim: no evidence identity, so no policy fetch; delivery is the legacy wire. */
const credentials = { cookies: { session: 'test-cookie' }, apiUrl: 'https://own.example.com', timestamp: 0 } as unknown as SSOCredentials;

const SEG_DEST = { project: 'Proj Seg', environmentUrl: 'https://seg.example.com', owner: 'a@example.com' };
const OTHER_DEST = { project: 'Proj Other', environmentUrl: 'https://other.example.com', owner: 'b@example.com' };

let base = '';
let home = '';

function hookLine(sessionId: string): string {
  return `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: sessionId, codemie_project_name: 'Proj Hook' }) })}\n`;
}

async function segmentOf(dest: { environmentUrl: string; owner: string }): Promise<string> {
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  return spoolSegment(dest);
}

/** A pending hooks-only session at the root (segment undefined) or inside `segment`, with its status. */
async function seedSession(sessionId: string, segment?: string, dest?: typeof SEG_DEST): Promise<string> {
  const dir = segment ? join(base, segment) : base;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.hooks.ndjson`), hookLine(sessionId));
  const { createStatus, writeStatus } = await import('../session-status.js');
  const { withSpoolSegment } = await import('../spool-paths.js');
  const write = (): Promise<void> => writeStatus(sessionId, createStatus());
  await (segment ? withSpoolSegment(segment, write) : write());
  if (dest) await writeFile(join(base, `${sessionId}.destination.json`), JSON.stringify(dest));
  return dir;
}

/** One tick of a proxy whose own segment is `segment`: the walk the plugin runs. */
async function tickAs(segment: string | undefined, creds: SSOCredentials | JWTCredentials = credentials): Promise<void> {
  const { walkSpool } = await import('../spool-walk.js');
  const { processSessionTick } = await import('../tick-processor.js');
  await walkSpool(segment, async (ids) => {
    await Promise.all(ids.map((id) => processSessionTick(id, creds)));
  });
}

const posted = (): Array<{ url: string; project?: string }> =>
  fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), project: (init as { headers: Record<string, string> }).headers['X-CodeMie-Project'] }));

describe('spool segments', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    base = await mkdtemp(join(tmpdir(), 'otlp-seg-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-seg-home-'));
    vi.stubEnv('CODEMIE_HOME', home);
    vi.stubEnv('OTLP_SEND_MAX_ATTEMPTS', '0'); // a hooks-only session is forwarded at once
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    readStateMock.mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://daemon.example.com' });
    const { useSpoolRoot } = await import('../spool-paths.js');
    useSpoolRoot(base);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it('sends each session in the matching subdirectory to its recorded project', async () => {
    const segment = await segmentOf(SEG_DEST);
    await seedSession('s-seg', segment, SEG_DEST);

    await tickAs(segment);

    expect(posted()).toEqual([{ url: 'https://seg.example.com/v1/analytics/cli-analytics/event-hooks', project: 'Proj Seg' }]);
    // The recorded destination names the environment: no daemon-state read for it.
    expect(readStateMock).not.toHaveBeenCalled();
  });

  it('non-matching proxy leaves another destination\'s status file byte-identical', async () => {
    const other = await segmentOf(OTHER_DEST);
    const dir = await seedSession('s-other', other, OTHER_DEST);
    const before = await readFile(join(dir, 's-other.status'));

    await tickAs(await segmentOf(SEG_DEST));
    const { sweepSpool } = await import('../sweep.js');
    await sweepSpool(await segmentOf(SEG_DEST));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(join(dir, 's-other.status'))).toEqual(before);
    expect((await readdir(dir)).sort()).toEqual(['s-other.hooks.ndjson', 's-other.status']);
  });

  it('JWT proxy walks no subdirectory', async () => {
    const { ownSpoolSegment } = await import('../spool-walk.js');
    const jwt = { token: 'test-token', apiUrl: 'https://seg.example.com' } as unknown as JWTCredentials;
    const segment = await segmentOf(SEG_DEST);
    await seedSession('s-seg', segment, SEG_DEST);

    const own = await ownSpoolSegment({ syncApiUrl: SEG_DEST.environmentUrl } as never, jwt, SEG_DEST.owner);
    expect(own).toBeUndefined();
    await tickAs(own, jwt);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('own segment: the session proxy\'s destination, else the daemon login\'s owner and environment; an empty owner matches nothing', async () => {
    const { ownSpoolSegment } = await import('../spool-walk.js');
    const segment = await segmentOf(SEG_DEST);

    expect(await ownSpoolSegment({ analyticsDestination: SEG_DEST } as never, credentials, '')).toBe(segment);
    expect(await ownSpoolSegment({ syncApiUrl: SEG_DEST.environmentUrl } as never, credentials, SEG_DEST.owner)).toBe(segment);
    expect(await ownSpoolSegment({ syncApiUrl: SEG_DEST.environmentUrl } as never, credentials, '')).toBeUndefined();
  });

  describe('SSO login without a sync API URL (CODEMIE_URL https://codemie.example.com, no CODEMIE_SYNC_API_URL)', () => {
    const login = {
      cookies: { session: 'test-cookie' },
      apiUrl: 'https://codemie.example.com/code-assistant-api',
      email: 'owner@example.com',
      timestamp: 0,
    } as unknown as SSOCredentials;
    const SSO_DEST = { project: 'proj-a', environmentUrl: login.apiUrl, owner: 'owner@example.com' };

    it('a background daemon without syncApiUrl takes its segment from its login apiUrl, the session proxy\'s segment', async () => {
      const { ownSpoolSegment } = await import('../spool-walk.js');
      const sessionProxy = await ownSpoolSegment({ analyticsDestination: SSO_DEST } as never, login, '');
      const daemon = await ownSpoolSegment({} as never, login, 'owner@example.com');

      expect(daemon).toBe(await segmentOf(SSO_DEST));
      expect(daemon).toBe(sessionProxy);
    });

    it('a session-proxy session recorded with the login apiUrl is delivered, not held with analytics_endpoint_mismatch', async () => {
      const { ownSpoolSegment } = await import('../spool-walk.js');
      const segment = await ownSpoolSegment({ analyticsDestination: SSO_DEST } as never, login, '');
      expect(segment).toBe(await segmentOf(SSO_DEST));
      await seedSession('s-sso', segment, SSO_DEST);

      await tickAs(segment, login);

      const { readStatus } = await import('../session-status.js');
      const { withSpoolSegment } = await import('../spool-paths.js');
      const status = await withSpoolSegment(segment as string, () => readStatus('s-sso'));
      expect(JSON.stringify(status ?? {})).not.toContain('analytics_endpoint_mismatch');
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
        'https://codemie.example.com/code-assistant-api/v1/analytics/cli-analytics/event-hooks'
      );
    });
  });

  it('root listing ignores subdirectories and sends a destination-less v0.17.5 record as before', async () => {
    await seedSession('s-root');
    // A directory whose name looks like a status file is not a session.
    await mkdir(join(base, 'looks-like.status'), { recursive: true });
    await seedSession('s-seg', await segmentOf(SEG_DEST), SEG_DEST);
    const { listSessionIds } = await import('../spool-paths.js');

    expect((await listSessionIds()).sort()).toEqual(['s-root']);
    await tickAs(undefined);

    expect(posted()).toEqual([{ url: 'https://daemon.example.com/v1/analytics/cli-analytics/event-hooks', project: 'Proj Hook' }]);
  });

  it('unmatched session survives 24 h and is removed after the evidence idle limit', async () => {
    const other = await segmentOf(OTHER_DEST);
    const dir = await seedSession('s-other', other, OTHER_DEST);
    const age = async (ms: number): Promise<void> => {
      const at = new Date(Date.now() - ms);
      for (const name of await readdir(dir)) await utimes(join(dir, name), at, at);
    };
    const { sweepSpool } = await import('../sweep.js');
    const own = await segmentOf(SEG_DEST);

    await age(25 * 3_600_000);
    await sweepSpool(own);
    expect((await readdir(dir)).sort()).toEqual(['s-other.hooks.ndjson', 's-other.status']);

    await age(91 * 86_400_000);
    await sweepSpool(own);
    expect(await readdir(dir)).toEqual([]);
    expect(await readdir(base)).not.toContain('s-other.destination.json');
  });

  it('two matching proxies send one session once', async () => {
    const segment = await segmentOf(SEG_DEST);
    await seedSession('s-seg', segment, SEG_DEST);

    await Promise.all([tickAs(segment), tickAs(segment)]);
    await tickAs(segment);

    expect(posted()).toHaveLength(1);
  });
});
