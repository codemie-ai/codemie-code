/**
 * AC8: a stored "no" stops and deletes the held governed background sessions of that project, environment and owner.
 * Session-proxy sessions (AC13), other projects', other owners' and work-funded sessions stay byte-identical, and no
 * destination segment directory is removed.
 * Real: spool paths under CODEMIE_HOME, record store, stop marker, verdict store, consent answers, owner-pending queue.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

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

    return { identity, segment, session, pending, spoolFiles, pendingFiles, stopReasonOf, refuse, agree, applyRefusals, sm, keyOf, paths, op };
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
});
