/**
 * AC8: a stored "no" stops and deletes the held governed background sessions of that project, environment and owner.
 * Session-proxy sessions (AC13), other projects', other owners' and work-funded sessions stay byte-identical, and no
 * destination segment directory is removed.
 * Real: spool paths under CODEMIE_HOME, record store, stop marker, verdict store, consent answers, owner-pending queue.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const API = 'https://api.example.com/code-assistant-api';
const OWNER = 'a@example.com';
const OTHER_OWNER = 'b@example.com';

async function tree(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.set(relative(dir, path), (await readFile(path)).toString('base64'));
    }
  };
  await walk(dir);
  return out;
}

describe('consent refusal (applyRefusals)', () => {
  let home = '';
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'consent-refusal-'));
    process.env.CODEMIE_HOME = home;
    vi.resetModules();
  });
  afterEach(async () => {
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(home, { recursive: true, force: true });
  });

  async function setup() {
    const rs = await import('@/agents/core/evidence/record-store.js');
    const sm = await import('@/agents/core/evidence/stop-marker.js');
    const pc = await import('@/agents/core/evidence/project-consent.js');
    const op = await import('@/agents/core/evidence/owner-pending.js');
    const { apiIdentity, ownerHash } = await import('@/agents/core/evidence/api-identity.js');
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const paths = await import('../spool-paths.js');
    const statusMod = await import('../session-status.js');
    const verdicts = await import('../verdict-store.js');
    const { applyRefusals } = await import('../consent-refusal.js');

    const identity = { api_identity: apiIdentity(API), owner_hash: ownerHash(OWNER) };
    const segment = spoolSegment({ environmentUrl: API, owner: OWNER });
    const keyOf = (sessionId: string, owner = OWNER) => rs.recordKey(apiIdentity(API), ownerHash(owner), sessionId);
    const fields = (sessionId: string, over: Record<string, unknown> = {}) => ({
      session_id: sessionId, launch_mode: 'native' as const, routed_via_codemie: false, routing_proof: 'proven' as const,
      project: 'Work', project_source: 'none' as const, api_identity: apiIdentity(API),
      funding_route: 'subscription' as const, collection_generation: 0, negotiate_publication: true as const, ...over,
    });

    /** A spooled session: evidence record, hooks bytes and a status (held for `hold` when given). */
    const session = async (
      sessionId: string,
      opts: { over?: Record<string, unknown>; owner?: string; hold?: string; personal?: boolean; inSegment?: boolean; destinationRecord?: boolean } = {}
    ): Promise<void> => {
      const owner = opts.owner ?? OWNER;
      const key = keyOf(sessionId, owner);
      const created = await rs.createOrRead(key, { ...fields(sessionId, opts.over), owner_hash: ownerHash(owner) } as never);
      expect(['created', 'existing']).toContain(created.kind);
      if (opts.personal) await verdicts.recordVerdict(key, { class: 'personal', status: 'determinate', basis: 'org_no_match', policy_version: 'v1' });
      const write = async (): Promise<void> => {
        await mkdir(paths.spoolRoot(), { recursive: true });
        await writeFile(paths.streamFile(sessionId, 'hooks'), `{"session_id":"${sessionId}"}\n`);
        const status = statusMod.createStatus();
        if (opts.hold) status.holds = { session: { reason: opts.hold as never, since: Date.now() } };
        await statusMod.writeStatus(sessionId, status);
      };
      if (opts.inSegment) await paths.withSpoolSegment(segment, write);
      else await write();
      if (opts.destinationRecord) {
        await writeFile(paths.destinationRecordFile(sessionId), JSON.stringify({ project: 'Work', environmentUrl: API, owner: OWNER }));
      }
    };

    const pending = (sessionId: string, over: Record<string, unknown> = {}) => op.enqueuePendingOwner({
      fp: segment, agentName: 'claude-code-otlp', api_identity: apiIdentity(API), session_id: sessionId,
      fields: fields(sessionId, over), events: [{ type: 'agent.tool.end', session_id: sessionId }],
    });

    const spoolFiles = async (sessionId: string, inSegment = false): Promise<string[]> => {
      const dir = inSegment ? join(paths.spoolBaseRoot(), segment) : paths.spoolBaseRoot();
      return (await readdir(dir).catch(() => [] as string[])).filter((f) => f.startsWith(`${sessionId}.`));
    };
    const pendingFiles = async (sessionId: string): Promise<number> => {
      let n = 0;
      const dir = join(op.pendingOwnerDir(), op.fpDirName(segment));
      for (const file of (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'))) {
        if ((JSON.parse(await readFile(join(dir, file), 'utf-8')) as { session_id: string }).session_id === sessionId) n += 1;
      }
      return n;
    };
    const stopReasonOf = async (sessionId: string): Promise<string | undefined> => {
      try {
        return (JSON.parse(await readFile(join(rs.evidenceDir(), rs.stopFileName(keyOf(sessionId))), 'utf-8')) as { reason: string }).reason;
      } catch {
        return undefined;
      }
    };
    const refuse = (project = 'work') => pc.writeAnswer({ ...identity, project }, 'no');
    const agree = (project = 'work') => pc.writeAnswer({ ...identity, project }, 'yes');

    return { identity, segment, session, pending, spoolFiles, pendingFiles, stopReasonOf, refuse, agree, applyRefusals, rs, sm, keyOf, paths, op };
  }

  it('stops and deletes held governed sessions of the refused project; leaves the rest byte-identical', async () => {
    const t = await setup();
    // Affected: a root session held for consent, one released into the destination segment (no destination record),
    // and an owner-pending batch of a session that froze a consent.
    await t.session('held-root', { hold: 'work_consent_required', personal: true });
    await t.session('held-seg', { hold: 'work_consent_required', inSegment: true });
    await t.pending('held-pend', { consent_ref: '0123456789abcdef' });
    // Untouched: session-proxy session of the same project (segment + destination record) and its owner-pending batch,
    // another project's session, a work-funded session, another owner's session, a non-Claude record.
    await t.session('proxy-seg', { hold: 'work_consent_required', personal: true, inSegment: true, destinationRecord: true });
    await t.session('proxy-pend', { destinationRecord: true });
    await t.pending('proxy-pend', { consent_ref: '0123456789abcdef' });
    await t.session('other-project', { over: { project: 'other' }, hold: 'work_consent_required', personal: true });
    await t.session('work-funded', { over: { funding_route: 'api_based' } });
    await t.session('unresolved', { hold: 'classification_unresolved' });
    await t.session('foreign-owner', { owner: OTHER_OWNER, hold: 'work_consent_required', personal: true });
    await t.session('legacy', { over: { funding_route: undefined, negotiate_publication: undefined }, personal: true });
    await t.refuse('  WORK ');

    const spoolBase = t.paths.spoolBaseRoot();
    const untouched = ['proxy-seg', 'proxy-pend', 'other-project', 'work-funded', 'unresolved', 'foreign-owner', 'legacy'];
    const before = await tree(home);

    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(3);

    for (const sid of ['held-root', 'held-seg', 'held-pend']) expect(await t.stopReasonOf(sid)).toBe('consent_revoked');
    expect(await t.spoolFiles('held-root')).toEqual([]);
    expect(await t.spoolFiles('held-seg', true)).toEqual([]);
    expect(await t.pendingFiles('held-pend')).toBe(0);

    const after = await tree(home);
    const kept = [...before].filter(([path]) => untouched.some((sid) => path.includes(`${sid}.`)));
    expect(kept.length).toBeGreaterThan(untouched.length);
    for (const [path, bytes] of kept) expect(after.get(path), path).toBe(bytes);
    expect(await t.pendingFiles('proxy-pend')).toBe(1);
    expect(await t.stopReasonOf('proxy-seg')).toBeUndefined();
    expect((await stat(join(spoolBase, t.segment))).isDirectory()).toBe(true);
  });

  it('deletes a later write of a stopped session on the next pass; a following yes neither releases nor restarts it', async () => {
    const t = await setup();
    await t.session('held-root', { hold: 'work_consent_required', personal: false });
    await t.refuse();
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(1);
    expect(await t.sm.isStopped(t.keyOf('held-root'))).toBe(true);

    // The session writes again (no hold, no status from before): deleted again while the "no" stands.
    await writeFile(t.paths.streamFile('held-root', 'hooks'), '{"session_id":"held-root"}\n');
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(1);
    expect(await t.spoolFiles('held-root')).toEqual([]);

    // A yes: nothing more is deleted, and the stop stays.
    await t.agree();
    await writeFile(t.paths.streamFile('held-root', 'hooks'), '{"session_id":"held-root"}\n');
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(0);
    expect(await t.sm.isStopped(t.keyOf('held-root'))).toBe(true);
    expect(await t.stopReasonOf('held-root')).toBe('consent_revoked');
    expect(await t.spoolFiles('held-root')).not.toEqual([]);
  });

  it('does nothing without a "no" for this identity, or when the answers file is unreadable', async () => {
    const t = await setup();
    await t.session('held-root', { hold: 'work_consent_required', personal: true });
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(0);
    await t.agree();
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(0);

    const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
    await writeFile(projectConsentPath(), '{not json');
    expect(await t.applyRefusals(t.identity, { segment: t.segment })).toBe(0);
    expect(await t.spoolFiles('held-root')).not.toEqual([]);
    expect(await t.sm.isStopped(t.keyOf('held-root'))).toBe(false);
  });

  it('skips a session whose record cannot be read and refuses the rest', async () => {
    const fixture = await setup();
    await fixture.session('held-unread', { hold: 'work_consent_required' });
    await fixture.session('held-root', { hold: 'work_consent_required' });
    await writeFile(join(fixture.rs.evidenceDir(), `${fixture.keyOf('held-unread')}.json`), '{not json');
    await fixture.refuse();

    expect(await fixture.applyRefusals(fixture.identity, { segment: fixture.segment })).toBe(1);

    expect(await fixture.spoolFiles('held-root')).toEqual([]);
    expect(await fixture.spoolFiles('held-unread')).not.toEqual([]);
  });

  describe('the daemon tick steps (tick-processor)', () => {
    const LOGIN_URL = 'https://api.example.com';
    const credentials = (email: string | undefined) => ({ cookies: { _oauth2_proxy: 'c' }, apiUrl: API, ...(email ? { email } : {}) });

    it('applyConsentRefusals: the forwarding login\'s identity is the key the no was written under', async () => {
      const t = await setup();
      const pc = await import('@/agents/core/evidence/project-consent.js');
      const { applyConsentRefusals } = await import('../tick-processor.js');
      await t.session('held-seg', { hold: 'work_consent_required', inSegment: true });
      await t.session('held-root', { hold: 'work_consent_required', personal: true });
      await pc.writeAnswer(pc.answerKeyOf({ project: 'Work', environmentUrl: `${API}/`, owner: ' A@example.com ' }), 'no');

      expect(await applyConsentRefusals(credentials(OWNER) as never, t.segment)).toBe(2);

      expect(await t.spoolFiles('held-seg', true)).toEqual([]);
      expect(await t.spoolFiles('held-root')).toEqual([]);
      expect(await t.stopReasonOf('held-seg')).toBe('consent_revoked');
      expect(await t.stopReasonOf('held-root')).toBe('consent_revoked');
    });

    it('applyConsentRefusals: credentials that yield no identity delete nothing', async () => {
      const t = await setup();
      const { applyConsentRefusals } = await import('../tick-processor.js');
      await t.session('held-seg', { hold: 'work_consent_required', inSegment: true });
      await t.refuse();

      expect(await applyConsentRefusals(credentials(undefined) as never, t.segment)).toBe(0);

      expect(await t.spoolFiles('held-seg', true)).not.toEqual([]);
      expect(await t.stopReasonOf('held-seg')).toBeUndefined();
    });

    it('applyStoredDestinationRefusals: with no usable login the stored destination names the identity and the segment', async () => {
      const t = await setup();
      const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { applyStoredDestinationRefusals } = await import('../tick-processor.js');
      await t.session('held-seg', { hold: 'work_consent_required', inSegment: true });
      await t.pending('held-pend', { consent_ref: '0123456789abcdef' });
      await t.session('other-project', { over: { project: 'other' }, hold: 'work_consent_required', personal: true });
      await t.refuse();

      // Nothing stored: no identity, nothing deleted.
      expect(await applyStoredDestinationRefusals()).toBe(0);
      await writeStoredDestination({ project: 'Work', environmentUrl: API, owner: OWNER, loginUrl: LOGIN_URL });

      expect(await applyStoredDestinationRefusals()).toBe(2);

      expect(await t.spoolFiles('held-seg', true)).toEqual([]);
      expect(await t.pendingFiles('held-pend')).toBe(0);
      expect(await t.spoolFiles('other-project')).not.toEqual([]);
    });
  });

  describe('refuseProject', () => {
    type Fixture = Awaited<ReturnType<typeof setup>>;
    const CONSENT_REF = '0123456789abcdef';
    const outcomes =(results: { sessionId: string; outcome: string }[] | undefined): string[] | undefined =>
      results?.map((result) => `${result.sessionId}:${result.outcome}`).sort();

    afterEach(() => {
      vi.doUnmock('../forward-lock.js');
      vi.doUnmock('@/agents/core/evidence/stop-marker.js');
      vi.doUnmock('@/agents/core/evidence/owner-pending.js');
    });

    /** Replaces the forward lock with one that is always busy and records the options of each attempt. */
    function busyForwardLock(): { deadlineMs?: number; mode: string }[] {
      const attempts: { deadlineMs?: number; mode: string }[] = [];
      vi.doMock('../forward-lock.js', () => ({
        acquireForwardLock: async (_sessionId: string, options: { deadlineMs?: number; mode: string }) => {
          attempts.push(options);
          // The clock moves on between two attempts, so a deadline computed per session would differ.
          await new Promise((resolve) => setTimeout(resolve, 5));
          return null;
        },
      }));
      return attempts;
    }

    it('stops and deletes the held governed sessions of the given project, whatever answer is stored; leaves the rest byte-identical', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      const { releaseHeldSessions } = await import('../hold-release.js');
      await fixture.session('held-root', { hold: 'work_consent_required', personal: true });
      await fixture.sm.writeNotice(fixture.keyOf('held-root'), 'work_consent_required', 'held-root');
      await fixture.session('held-seg', { hold: 'work_consent_required', inSegment: true });
      await fixture.pending('held-pend', { consent_ref: CONSENT_REF });
      await fixture.session('proxy-seg', { hold: 'work_consent_required', personal: true, inSegment: true, destinationRecord: true });
      await fixture.session('proxy-pend', { destinationRecord: true });
      await fixture.pending('proxy-pend', { consent_ref: CONSENT_REF });
      await fixture.session('other-project', { over: { project: 'other' }, hold: 'work_consent_required', personal: true });
      await fixture.session('work-funded', { over: { funding_route: 'api_based' } });
      await fixture.session('unresolved', { hold: 'classification_unresolved' });
      await fixture.session('foreign-owner', { owner: OTHER_OWNER, hold: 'work_consent_required', personal: true });
      await fixture.session('legacy', { over: { funding_route: undefined, negotiate_publication: undefined }, personal: true });
      await fixture.agree();

      const held = ['held-pend', 'held-root', 'held-seg'];
      const untouched = ['proxy-seg', 'proxy-pend', 'other-project', 'work-funded', 'unresolved', 'foreign-owner', 'legacy'];
      const before = await tree(home);

      const results = await refuseProject(fixture.identity, '  WORK ', { segment: fixture.segment });

      expect(outcomes(results)).toEqual(held.map((sid) => `${sid}:deleted`));
      for (const sid of held) expect(await fixture.stopReasonOf(sid), sid).toBe('consent_revoked');
      expect(await fixture.spoolFiles('held-root')).toEqual([]);
      expect(await fixture.spoolFiles('held-seg', true)).toEqual([]);
      expect(await fixture.pendingFiles('held-pend')).toBe(0);

      const after = await tree(home);
      const kept = [...before].filter(([path]) => untouched.some((sid) => path.includes(`${sid}.`)));
      expect(kept.length).toBeGreaterThan(untouched.length);
      for (const [path, bytes] of kept) expect(after.get(path), path).toBe(bytes);
      expect(await fixture.pendingFiles('proxy-pend')).toBe(1);

      const released = await releaseHeldSessions(fixture.identity, { segment: fixture.segment });
      expect(released.filter((result) => held.includes(result.sessionId))).toEqual([]);
    });

    it('stops a session whose forward lock stays busy and leaves its files; a later yes does not release it', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      const { acquireForwardLock } = await import('../forward-lock.js');
      const { releaseHeldSessions } = await import('../hold-release.js');
      const { readRecord } = await import('@/agents/core/evidence/record-store.js');
      await fixture.session('held-root', { hold: 'work_consent_required', personal: true });
      await fixture.session('held-seg', { hold: 'work_consent_required', inSegment: true });
      const held = ['held-root', 'held-seg'];

      const locks = [
        await acquireForwardLock('held-root', { mode: 'try' }),
        await fixture.paths.withSpoolSegment(fixture.segment, () => acquireForwardLock('held-seg', { mode: 'try' })),
      ];
      try {
        expect(locks.every((lock) => lock !== null)).toBe(true);
        const results = await refuseProject(fixture.identity, 'Work', { segment: fixture.segment, lockWaitMs: 50 });
        expect(outcomes(results)).toEqual(held.map((sid) => `${sid}:files_left`));
      } finally {
        for (const lock of locks) await lock?.release();
      }
      expect(await fixture.spoolFiles('held-root')).not.toEqual([]);
      expect(await fixture.spoolFiles('held-seg', true)).not.toEqual([]);
      for (const sid of held) expect(await fixture.sm.isStopped(fixture.keyOf(sid)), sid).toBe(true);

      await fixture.agree();
      const released = await releaseHeldSessions(fixture.identity, { segment: fixture.segment });
      expect(released.map((result) => `${result.sessionId}:${result.outcome}`).sort()).toEqual(held.map((sid) => `${sid}:stopped`));
      for (const sid of held) {
        const found = await readRecord(fixture.keyOf(sid));
        expect(found?.kind, sid).toBe('existing');
        expect(found?.kind === 'existing' ? found.record.consent_ref : 'unread', sid).toBeUndefined();
      }
    });

    it('waits for the forward locks of the whole walk until one deadline', async () => {
      const attempts = busyForwardLock();
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('held-root', { hold: 'work_consent_required', personal: true });
      await fixture.session('held-seg', { hold: 'work_consent_required', inSegment: true });

      const results = await refuseProject(fixture.identity, 'Work', { segment: fixture.segment });

      expect(outcomes(results)).toEqual(['held-root:files_left', 'held-seg:files_left']);
      expect(attempts.map((attempt) => attempt.mode)).toEqual(['wait', 'wait']);
      expect(typeof attempts[0].deadlineMs).toBe('number');
      expect(attempts[1].deadlineMs).toBe(attempts[0].deadlineMs);
    });

    it('reports a session whose stop cannot be recorded as not stopped and deletes nothing of it', async () => {
      vi.doMock('@/agents/core/evidence/stop-marker.js', async (orig) => ({
        ...(await orig<typeof import('@/agents/core/evidence/stop-marker.js')>()),
        writeStop: async () => {
          throw new Error('stop marker busy');
        },
      }));
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('held-root', { hold: 'work_consent_required', personal: true });

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([{ sessionId: 'held-root', outcome: 'not_stopped' }]);

      expect(await fixture.spoolFiles('held-root')).not.toEqual([]);
      expect(await fixture.sm.isStopped(fixture.keyOf('held-root'))).toBe(false);
      const { logger } = await import('@/utils/logger.js');
      expect(vi.mocked(logger.debug).mock.calls.map(([message]) => message)).toContain('[consent-refusal] stop not recorded');
    });

    it.each([
      ['status', { hold: 'work_consent_required' }, (fixture: Fixture) => fixture.paths.statusFile('held-unread')],
      ['evidence record', { hold: 'work_consent_required' }, (fixture: Fixture) => join(fixture.rs.evidenceDir(), `${fixture.keyOf('held-unread')}.json`)],
      ['verdict', {}, (fixture: Fixture) => join(fixture.rs.evidenceDir(), fixture.rs.verdictFileName(fixture.keyOf('held-unread')))],
    ])('reports a session whose %s cannot be read as not stopped and changes nothing of it', async (_label, sessionOptions, unreadable) => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('held-unread', sessionOptions);
      await fixture.session('held-root', { hold: 'work_consent_required' });
      await writeFile(unreadable(fixture), '{not json');

      const results = await refuseProject(fixture.identity, 'Work', { segment: fixture.segment });

      expect(outcomes(results)).toEqual(['held-root:deleted', 'held-unread:not_stopped']);
      expect(await fixture.spoolFiles('held-unread')).not.toEqual([]);
      expect(await fixture.stopReasonOf('held-unread')).toBeUndefined();
    });

    it('returns undefined when a held batch cannot be read', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      const pendingDir = join(fixture.op.pendingOwnerDir(), fixture.op.fpDirName(fixture.segment));
      await mkdir(pendingDir, { recursive: true });
      await writeFile(join(pendingDir, `${Date.now()}-${'0'.repeat(16)}.json`), '{not json');

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toBeUndefined();
    });

    it('takes a held batch that is gone between the listing and the read as handled, not as unread', async () => {
      let consumed = '';
      // The daemon's replay removes the batch after the listing: the name filter runs between the listing and the read.
      vi.doMock('@/agents/core/evidence/owner-pending.js', async (orig) => {
        const actual = await orig<typeof import('@/agents/core/evidence/owner-pending.js')>();
        return {
          ...actual,
          entryFirstAt: (fileName: string) => {
            if (consumed) rmSync(consumed, { force: true });
            return actual.entryFirstAt(fileName);
          },
        };
      });
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      const pendingDir = join(fixture.op.pendingOwnerDir(), fixture.op.fpDirName(fixture.segment));
      await mkdir(pendingDir, { recursive: true });
      consumed = join(pendingDir, `${Date.now()}-${'0'.repeat(16)}.json`);
      await writeFile(consumed, '{not json'); // read after all, it would be reported as unread

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([]);
    });

    it('reports a session one of whose files cannot be removed as stopped with its files left', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('held-root', { hold: 'work_consent_required', personal: true });
      // A directory where a stream file belongs: it cannot be unlinked on any platform.
      await mkdir(fixture.paths.streamFile('held-root', 'logs'));

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([{ sessionId: 'held-root', outcome: 'files_left' }]);

      expect(await fixture.stopReasonOf('held-root')).toBe('consent_revoked');
    });

    it('returns undefined when the spool cannot be listed', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await mkdir(dirname(fixture.paths.spoolRoot()), { recursive: true });
      await writeFile(fixture.paths.spoolRoot(), 'not a directory');

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toBeUndefined();
    });

    it('returns no result when there is no spool yet', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([]);
    });

    it('gives one result for a session held both at the root and in owner-pending', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('both', { hold: 'work_consent_required', personal: true });
      await fixture.pending('both', { consent_ref: CONSENT_REF });

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([{ sessionId: 'both', outcome: 'deleted' }]);

      expect(await fixture.spoolFiles('both')).toEqual([]);
      expect(await fixture.pendingFiles('both')).toBe(0);
    });

    it('keeps the worst outcome of a session met twice', async () => {
      busyForwardLock();
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('both', { hold: 'work_consent_required', personal: true });
      await fixture.pending('both', { consent_ref: CONSENT_REF });

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([{ sessionId: 'both', outcome: 'files_left' }]);

      expect(await fixture.spoolFiles('both')).not.toEqual([]);
      expect(await fixture.pendingFiles('both')).toBe(0);
    });
  });

  describe('an API-key session that froze a consent (EPMCDME-18447)', () => {
    const CONSENT_REF = '0123456789abcdef';
    const apiKey = { funding_route: 'api_based', consent_ref: CONSENT_REF };

    /** Work sessions of project Work: API-key ones (one Personal) and a subscription one, all with a frozen consent. */
    async function seed(fixture: Awaited<ReturnType<typeof setup>>): Promise<void> {
      await fixture.session('api-work', { over: apiKey });
      await fixture.session('api-work-seg', { over: apiKey, inSegment: true });
      await fixture.pending('api-work-pend', apiKey);
      await fixture.session('api-personal', { over: apiKey, personal: true });
      await fixture.session('subscription', { over: { consent_ref: CONSENT_REF } });
    }

    async function expectWorkSessionsKept(fixture: Awaited<ReturnType<typeof setup>>, before: Map<string, string>): Promise<void> {
      const kept = ['api-work', 'api-work-seg', 'api-work-pend'];
      for (const sid of kept) expect(await fixture.stopReasonOf(sid), sid).toBeUndefined();
      expect(await fixture.spoolFiles('api-work')).not.toEqual([]);
      expect(await fixture.spoolFiles('api-work-seg', true)).not.toEqual([]);
      expect(await fixture.pendingFiles('api-work-pend')).toBe(1);
      const after = await tree(home);
      const files = [...before].filter(([path]) => kept.some((sid) => path.includes(`${sid}.`)));
      expect(files.length).toBeGreaterThan(kept.length);
      for (const [path, bytes] of files) expect(after.get(path), path).toBe(bytes);
    }

    it('refuseProject keeps an API-key work session and stops the subscription and Personal ones', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await seed(fixture);
      const before = await tree(home);

      const results = await refuseProject(fixture.identity, 'Work', { segment: fixture.segment });

      expect(results?.map((r) => `${r.sessionId}:${r.outcome}`).sort()).toEqual(['api-personal:deleted', 'subscription:deleted']);
      expect(await fixture.stopReasonOf('subscription')).toBe('consent_revoked');
      expect(await fixture.stopReasonOf('api-personal')).toBe('consent_revoked');
      expect(await fixture.spoolFiles('subscription')).toEqual([]);
      expect(await fixture.spoolFiles('api-personal')).toEqual([]);
      await expectWorkSessionsKept(fixture, before);
    });

    it('applyRefusals under a stored "no" keeps an API-key work session and stops the subscription and Personal ones', async () => {
      const fixture = await setup();
      await seed(fixture);
      await fixture.refuse();
      const before = await tree(home);

      expect(await fixture.applyRefusals(fixture.identity, { segment: fixture.segment })).toBe(2);

      expect(await fixture.stopReasonOf('subscription')).toBe('consent_revoked');
      expect(await fixture.stopReasonOf('api-personal')).toBe('consent_revoked');
      expect(await fixture.spoolFiles('subscription')).toEqual([]);
      expect(await fixture.spoolFiles('api-personal')).toEqual([]);
      await expectWorkSessionsKept(fixture, before);
    });

    it('an API-key session held for a work consent is still stopped and deleted', async () => {
      const fixture = await setup();
      const { refuseProject } = await import('../consent-refusal.js');
      await fixture.session('api-held', { over: apiKey, hold: 'work_consent_required' });

      expect(await refuseProject(fixture.identity, 'Work', { segment: fixture.segment })).toEqual([{ sessionId: 'api-held', outcome: 'deleted' }]);
      expect(await fixture.stopReasonOf('api-held')).toBe('consent_revoked');
      expect(await fixture.spoolFiles('api-held')).toEqual([]);
    });
  });
});
