/**
 * EPMCDME-18448: a background daemon that replays hook events held for its stored destination into the destination
 * segment records the session's destination, so the tick sends the session there instead of holding it as
 * `analytics_endpoint_mismatch` until it is dropped. Also covers how the daemon finds that destination
 * (`segmentDestination`) and the repair of sessions spooled before replays recorded one (`recordMissingDestinations`).
 * Real spool files, owner-pending queue and record store in temp dirs; only the network, the daemon state and the logger
 * are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { loginSender } from '../sender.js';
import { join } from 'node:path';
import { toSSOAuth } from '../../../../auth/selection.js';
import type { SSOAuth } from '../../../../auth/types.js';

const readStateMock = vi.fn();
const fetchMock = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ENV = 'https://seg.example.com';
const DEST = { project: 'Proj Seg', environmentUrl: ENV, owner: 'a@example.com' };
const OTHER_DEST = { project: 'Proj Other', environmentUrl: 'https://other.example.com', owner: 'b@example.com' };
const login: SSOAuth = toSSOAuth(
  { type: 'cookie', record: { cookies: { session: 'test-cookie' }, apiUrl: ENV, email: DEST.owner } } as Parameters<typeof toSSOAuth>[0],
  ENV
);

let base = '';
let home = '';

async function segmentOf(dest: { environmentUrl: string; owner: string }): Promise<string> {
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  return spoolSegment(dest);
}

/** Queues one held batch of `sessionId` bound to `fp` (a destination segment, or the no-destination binding). */
async function hold(sessionId: string, fp: string, project = DEST.project): Promise<void> {
  const { enqueuePendingOwner } = await import('@/agents/core/evidence/owner-pending.js');
  const ok = await enqueuePendingOwner({
    fp,
    agentName: 'claude-code-otlp',
    api_identity: ENV,
    session_id: sessionId,
    fields: {
      session_id: sessionId, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
      project, project_source: project ? 'profile' : 'none', api_identity: ENV, po: 'p',
    } as never,
    cwd: base,
    project_at_cwd: project,
    events: [{ type: 'agent.session.start', session_id: sessionId, codemie_project_name: project, event_id: `${sessionId}-e1` }],
  });
  expect(ok).toBe(true);
}

/** Writes the `proxy connect` stored destination into the temp CODEMIE_HOME. */
async function storeDestination(dest: typeof DEST): Promise<void> {
  await writeFile(
    join(home, 'background-destination.json'),
    JSON.stringify({ version: 1, ...dest, loginUrl: dest.environmentUrl, savedAt: Date.now() })
  );
}

const hooksOf = (segment: string, sessionId: string): Promise<string> =>
  readFile(join(base, segment, `${sessionId}.hooks.ndjson`), 'utf-8').catch(() => '');

async function destinationOf(sessionId: string): Promise<unknown> {
  const { readSessionDestination } = await import('../session-destination.js');
  return readSessionDestination(sessionId);
}

describe('owner-pending replay records the session destination (EPMCDME-18448)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    base = await mkdtemp(join(tmpdir(), 'otlp-opdest-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-opdest-home-'));
    vi.stubEnv('CODEMIE_HOME', home);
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

  describe('processPendingOwner', () => {
    it('should record the destination of a segment-bound session it replays, so the session resolves an endpoint in the segment', async () => {
      const segment = await segmentOf(DEST);
      await hold('s-held', segment);
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(login, undefined, undefined, segment, undefined, DEST);

      expect(await hooksOf(segment, 's-held')).not.toBe('');
      expect(await destinationOf('s-held')).toEqual(DEST);
      const { resolveSessionEndpoint } = await import('../classification.js');
      const { withSpoolSegment } = await import('../spool-paths.js');
      const endpoint = await withSpoolSegment(segment, () => resolveSessionEndpoint('s-held', loginSender(login, segment)));
      expect(endpoint).not.toBeNull();
      expect(endpoint?.project).toBe(DEST.project);
    });

    it('should leave the session unresolvable in the segment when no destination is passed (the pre-fix behaviour)', async () => {
      const segment = await segmentOf(DEST);
      await hold('s-held', segment);
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(login, undefined, undefined, segment);

      expect(await hooksOf(segment, 's-held')).not.toBe('');
      expect(await destinationOf('s-held')).toBeNull();
      const { resolveSessionEndpoint } = await import('../classification.js');
      const { withSpoolSegment } = await import('../spool-paths.js');
      expect(await withSpoolSegment(segment, () => resolveSessionEndpoint('s-held', loginSender(login, segment)))).toBeNull();
    });

    it('should not replace a destination already recorded for the session', async () => {
      const segment = await segmentOf(DEST);
      const recorded = { ...DEST, project: 'Proj Recorded' };
      await writeFile(join(base, 's-held.destination.json'), JSON.stringify(recorded));
      await hold('s-held', segment);
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(login, undefined, undefined, segment, undefined, DEST);

      expect(await hooksOf(segment, 's-held')).not.toBe('');
      expect(await destinationOf('s-held')).toEqual(recorded);
    });

    it('should record the stored destination with the unbound project for a batch held with no destination', async () => {
      const segment = await segmentOf(DEST);
      const { NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
      await hold('s-unbound', NO_DESTINATION_HOLD, '');
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(
        login, undefined, undefined, segment,
        { fp: NO_DESTINATION_HOLD, project: 'Proj Unbound' },
        { ...DEST, project: 'Proj Stored' }
      );

      expect(await hooksOf(segment, 's-unbound')).not.toBe('');
      expect(await destinationOf('s-unbound')).toEqual({ ...DEST, project: 'Proj Unbound' });
    });

    it('should record the project the held hooks were stamped with when the stored project changed since the hold', async () => {
      const segment = await segmentOf(DEST);
      await hold('s-moved', segment, 'Proj Old');
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(login, undefined, undefined, segment, undefined, { ...DEST, project: 'Proj New' });

      expect(await hooksOf(segment, 's-moved')).not.toBe('');
      expect(await destinationOf('s-moved')).toEqual({ ...DEST, project: 'Proj Old' });
    });

    it('should record nothing for an entry it does not replay (another segment)', async () => {
      const segment = await segmentOf(DEST);
      const other = await segmentOf(OTHER_DEST);
      await hold('s-other', other);
      const { processPendingOwner } = await import('../owner-pending-replay.js');

      await processPendingOwner(login, undefined, undefined, segment, undefined, DEST);

      expect(await hooksOf(other, 's-other')).toBe('');
      expect(await destinationOf('s-other')).toBeNull();
    });
  });

  describe('segmentDestination', () => {
    it('should return the session proxy\'s configured destination', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      expect(await segmentDestination({ analyticsDestination: DEST } as never, await segmentOf(DEST))).toEqual(DEST);
    });

    it('should return undefined with no segment, even for a session proxy', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      await storeDestination(DEST);
      expect(await segmentDestination({ analyticsDestination: DEST } as never, undefined)).toBeUndefined();
      expect(await segmentDestination({} as never, undefined)).toBeUndefined();
    });

    it('should return the stored destination for a background daemon whose segment is that destination\'s', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      await storeDestination(DEST);
      expect(await segmentDestination({} as never, await segmentOf(DEST))).toEqual(DEST);
      expect(await segmentDestination(undefined, await segmentOf(DEST))).toEqual(DEST);
    });

    it('should return undefined when the stored destination belongs to another segment', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      await storeDestination(DEST);
      expect(await segmentDestination({} as never, await segmentOf(OTHER_DEST))).toBeUndefined();
    });

    it('should return undefined when no destination is stored', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      expect(await segmentDestination({} as never, await segmentOf(DEST))).toBeUndefined();
    });

    it('should return undefined when the stored destination is unreadable', async () => {
      const { segmentDestination } = await import('../spool-walk.js');
      await writeFile(join(home, 'background-destination.json'), 'not json');
      expect(await segmentDestination({} as never, await segmentOf(DEST))).toBeUndefined();
    });
  });

  describe('recordMissingDestinations', () => {
    async function seedSegmentSession(segment: string, sessionId: string): Promise<void> {
      await mkdir(join(base, segment), { recursive: true });
      await writeFile(join(base, segment, `${sessionId}.hooks.ndjson`), '{}\n');
    }

    it('should record the destination for segment sessions without one and keep existing records', async () => {
      const segment = await segmentOf(DEST);
      const recorded = { ...DEST, project: 'Proj Recorded' };
      await seedSegmentSession(segment, 's-missing');
      await seedSegmentSession(segment, 's-recorded');
      await writeFile(join(base, 's-recorded.destination.json'), JSON.stringify(recorded));
      const { recordMissingDestinations } = await import('../spool-walk.js');

      await recordMissingDestinations(segment, DEST);

      expect(await destinationOf('s-missing')).toEqual(DEST);
      expect(await destinationOf('s-recorded')).toEqual(recorded);
    });

    it('should record the project the session is bound to rather than the stored one', async () => {
      const segment = await segmentOf(DEST);
      await seedSegmentSession(segment, 's-bound');
      await writeFile(join(base, segment, 's-bound.status'), JSON.stringify({ project: 'Proj Bound' }));
      const { recordMissingDestinations } = await import('../spool-walk.js');

      await recordMissingDestinations(segment, DEST);

      expect(await destinationOf('s-bound')).toEqual({ ...DEST, project: 'Proj Bound' });
    });

    it('should not record a destination for sessions at the spool root or in another segment', async () => {
      const segment = await segmentOf(DEST);
      await writeFile(join(base, 's-root.hooks.ndjson'), '{}\n');
      await seedSegmentSession(await segmentOf(OTHER_DEST), 's-elsewhere');
      const { recordMissingDestinations } = await import('../spool-walk.js');

      await recordMissingDestinations(segment, DEST);

      expect(await destinationOf('s-root')).toBeNull();
      expect(await destinationOf('s-elsewhere')).toBeNull();
    });

    it('should not throw for a segment directory that does not exist', async () => {
      const { recordMissingDestinations } = await import('../spool-walk.js');
      await expect(recordMissingDestinations(await segmentOf(DEST), DEST)).resolves.toBeUndefined();
    });
  });
});
