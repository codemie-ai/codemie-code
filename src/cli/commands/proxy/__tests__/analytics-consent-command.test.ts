/**
 * Actions of `codemie proxy analytics consent grant|revoke|list`: one answer per project + environment + login owner
 * (the background destination's project), the forms kept with a whole-project meaning, the old `work-consent.json`
 * entries a revoke still removes, and the list of both. Real stores over a temp home.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;
let work: string;
const identityMock = vi.fn();
const promptMock = vi.fn();

vi.mock('@/utils/paths.js', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths.js')>('@/utils/paths.js');
  return { ...actual, getCodemiePath: (...p: string[]) => join(tempDir, ...p), resolveHomeDir: (r = '') => join(tempDir, 'home', r) };
});
vi.mock('@/utils/project-root.js', () => ({ resolveProjectRoot: () => work }));
vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: identityMock }));
vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));
const daemon = vi.hoisted(() => ({ readState: vi.fn(), isDaemonAlive: vi.fn(), isOlderDaemon: vi.fn(), readConnectionRecord: vi.fn(), stopDaemon: vi.fn(), startFromState: vi.fn() }));
vi.mock('../daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readState: daemon.readState,
  isDaemonAlive: daemon.isDaemonAlive,
  isOlderDaemon: daemon.isOlderDaemon,
  readConnectionRecord: daemon.readConnectionRecord,
  stopDaemon: daemon.stopDaemon,
}));
vi.mock('../otlp-cold-start.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startFromState: daemon.startFromState,
}));

type WalkResult = Array<{ sessionId: string; outcome: 'deleted' | 'files_left' | 'not_stopped' }> | undefined;
/** `walk` set: what the command's refusal walk answers instead of walking the spool. */
const refusal = vi.hoisted(() => ({ walk: undefined as (() => Promise<WalkResult>) | undefined }));
vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js')>();
  return {
    ...actual,
    refuseProject: (...args: Parameters<typeof actual.refuseProject>) => (refusal.walk ? refusal.walk() : actual.refuseProject(...args)),
  };
});

const destination = { project: 'Proj-A', environmentUrl: 'https://api.example.com', owner: 'u@example.com', loginUrl: 'https://api.example.com' };
const NOT_STOPPED = 'not stopped yet: run `codemie proxy analytics consent revoke` again before granting consent';
const FILES_LEFT = 'stopped, nothing of it is sent; its held data is still on disk: run `codemie proxy analytics consent revoke` again to delete it';

describe('consent grant / revoke / list actions', () => {
  let out: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;
  let tty: boolean | undefined;
  let id: { api_identity: string; owner_hash: string };

  beforeEach(async () => {
    // Canonical like the code's paths: on Windows tmpdir() may be the 8.3 short form (RUNNER~1).
    tempDir = await realpath(await mkdtemp(join(tmpdir(), 'codemie-consent-cmd-')));
    work = join(tempDir, 'repo');
    await mkdir(join(work, 'sub'), { recursive: true });
    const { answerKeyOf } = await import('@/agents/core/evidence/project-consent.js');
    const { owner_hash, api_identity } = answerKeyOf(destination);
    id = { owner_hash, api_identity };
    identityMock.mockReset().mockResolvedValue(id);
    promptMock.mockReset();
    daemon.readState.mockReset().mockResolvedValue(null);
    daemon.isDaemonAlive.mockReset().mockResolvedValue(false);
    daemon.isOlderDaemon.mockReset().mockResolvedValue(false);
    refusal.walk = undefined;
    daemon.readConnectionRecord.mockReset().mockResolvedValue(null);
    // A stopped daemon reads as gone; the restarted one carries the consent protocol.
    daemon.stopDaemon.mockReset().mockImplementation(async () => { daemon.isDaemonAlive.mockResolvedValue(false); return true; });
    daemon.startFromState.mockReset().mockImplementation(async (state: object) => ({ ...state, consentProtocol: 1 }));
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
    err = vi.spyOn(console, 'error').mockImplementation(() => {});
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    tty = process.stdin.isTTY;
    process.exitCode = 0;
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeStoredDestination(destination);
  });
  afterEach(async () => {
    // Release the logger's file in the temp home first (before resetModules swaps the instance): Windows cannot delete an open file.
    await (await import('@/utils/logger.js')).logger.close();
    process.stdin.isTTY = tty as boolean;
    process.exitCode = 0;
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = async (args: string[]) => {
    const { createProxyAnalyticsCommand } = await import('../analytics-command.js');
    await createProxyAnalyticsCommand().parseAsync(args, { from: 'user' });
  };
  const store = async () => {
    const { consentStorePath } = await import('@/agents/core/evidence/consent-store.js');
    return readFile(consentStorePath(), 'utf-8').then((s) => JSON.parse(s) as { entries: Array<Record<string, unknown>> }, () => ({ entries: [] }));
  };
  const answers = async (): Promise<Array<Record<string, unknown>>> => {
    const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
    return readFile(projectConsentPath(), 'utf-8').then((s) => (JSON.parse(s) as { answers: Array<Record<string, unknown>> }).answers, () => []);
  };
  const answerOf = async (): Promise<string | undefined> => (await answers())[0]?.answer as string | undefined;
  const said = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.flat().join(' ');
  const notices = (): string => stderr.mock.calls.map((c) => String(c[0])).join('');
  const seedFolder = async (folder: string, project = 'Proj-A') => {
    const { connectFolder } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
    await connectFolder({ ...id, project }, folder);
  };
  /** A held governed background session of `project` (record, hold, hooks bytes) at the spool root, or in `segment` with no destination record. */
  const seedHeld = async (sessionId: string, project: string, ident: { api_identity: string; owner_hash: string }, segment?: string): Promise<() => Promise<boolean>> => {
    const rs = await import('@/agents/core/evidence/record-store.js');
    const paths = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
    const statusMod = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
    const key = rs.recordKey(ident.api_identity, ident.owner_hash, sessionId);
    await rs.createOrRead(key, {
      session_id: sessionId, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', project,
      project_source: 'none', api_identity: ident.api_identity, owner_hash: ident.owner_hash, funding_route: 'subscription', negotiate_publication: true, collection_generation: 0,
    });
    const inScope = <T>(fn: () => Promise<T>): Promise<T> => (segment ? paths.withSpoolSegment(segment, fn) : fn());
    await inScope(async () => {
      await mkdir(paths.spoolRoot(), { recursive: true });
      await writeFile(paths.streamFile(sessionId, 'hooks'), `{"session_id":"${sessionId}"}\n`);
      const status = statusMod.createStatus();
      status.holds = { session: { reason: 'work_consent_required', since: Date.now() } };
      await statusMod.writeStatus(sessionId, status);
    });
    await (await import('@/agents/core/evidence/stop-marker.js')).writeNotice(key, 'work_consent_required', sessionId);
    return () => inScope(() => readFile(paths.streamFile(sessionId, 'hooks'), 'utf-8').then(() => true, () => false));
  };
  /** A held batch of a session of `project` that froze a consent, in the owner-pending queue of `segment`; answers how many batches are left there. */
  const seedPending = async (sessionId: string, project: string, ident: { api_identity: string }, segment: string): Promise<() => Promise<number>> => {
    const pendingQueue = await import('@/agents/core/evidence/owner-pending.js');
    await pendingQueue.enqueuePendingOwner({
      fp: segment, agentName: 'claude-code-otlp', api_identity: ident.api_identity, session_id: sessionId,
      fields: {
        session_id: sessionId, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', project, project_source: 'none',
        api_identity: ident.api_identity, funding_route: 'subscription', collection_generation: 0, negotiate_publication: true, consent_ref: '0123456789abcdef',
      },
      events: [{ type: 'agent.tool.end', session_id: sessionId }],
    });
    const pendingDir = join(pendingQueue.pendingOwnerDir(), pendingQueue.fpDirName(segment));
    return async () => (await readdir(pendingDir).catch(() => [] as string[])).filter((name) => name.endsWith('.json')).length;
  };
  const connectFolderFor = async (key: { api_identity: string; owner_hash: string; project: string }, folder: string) => {
    const { connectFolder } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
    await connectFolder(key, folder);
  };
  const seedAllFolders = async () => {
    const { connectAllFolders } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
    await connectAllFolders(id);
  };

  describe('grant', () => {
    it('--yes records a yes for the destination\'s project, environment and owner; work-consent.json is not written', async () => {
      await run(['consent', 'grant', '--yes']);
      expect(process.exitCode).toBe(0);
      expect(await answers()).toEqual([expect.objectContaining({ ...id, project: 'Proj-A', answer: 'yes' })]);
      expect((await store()).entries).toHaveLength(0);
      expect(said(out)).toContain('Project: Proj-A');
      expect(said(out)).toContain('Consent recorded for project Proj-A.');
      expect(said(out)).not.toContain('start after');
      expect(notices()).toBe('');
    });

    // @case add-codemie-proxy-analytics-resend_TC_008
    it("names resend in its own success output, in proxy doctor's no-consent fix text, and in its related-command list", async () => {
      await run(['consent', 'grant', '--yes']);
      expect(said(out)).toContain('Sessions already held for lack of consent: codemie proxy analytics resend');

      const { HOLD_REASONS } = await import('../doctor/delivery-sections.js');
      expect(HOLD_REASONS.work_consent_required.fix).toContain('codemie proxy analytics resend');

      const { RELATED } = await import('@/cli/related-commands.js');
      expect(RELATED['proxy analytics consent grant'].related.map((r) => r.path)).toContain('codemie proxy analytics resend');
    });

    it.each([
      ['a path', (w: string) => ['consent', 'grant', w, '--yes']],
      ['--all', () => ['consent', 'grant', '--all', '--yes']],
    ])('the %s form records a yes for the whole project and prints the plain notice', async (_label, args) => {
      await run(args(work));
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('yes');
      expect((await store()).entries).toHaveLength(0);
      expect(notices()).toContain('whole project');
      expect(notices()).not.toContain('Deprecated');
    });

    it('--project naming the chosen project (any case) records a yes', async () => {
      await run(['consent', 'grant', '--project', 'proj-a', '--yes']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('yes');
    });

    it('--project naming another project records nothing and names the chosen project', async () => {
      await run(['consent', 'grant', '--project', 'Other', '--yes']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('Proj-A');
      expect(await answers()).toEqual([]);
    });

    it('a re-grant after a no turns it into a yes', async () => {
      await run(['consent', 'revoke']);
      expect(await answerOf()).toBe('no');
      await run(['consent', 'grant', '--yes']);
      expect(await answerOf()).toBe('yes');
    });

    it('without --yes and without a TTY it refuses (exit 1) and nothing is recorded', async () => {
      process.stdin.isTTY = false as never;
      await run(['consent', 'grant']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('--yes');
      expect(promptMock).not.toHaveBeenCalled();
      expect(await answers()).toEqual([]);
    });

    it('an interactive "no" changes nothing', async () => {
      process.stdin.isTTY = true as never;
      promptMock.mockResolvedValue({ ok: false });
      await run(['consent', 'grant']);
      expect(said(out)).toContain('Nothing changed');
      expect(await answers()).toEqual([]);
    });

    it('a Copilot connector is refused for both actions and nothing is written', async () => {
      await run(['consent', 'grant', '--yes', '--copilot-cli-otlp']);
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
      await run(['consent', 'revoke', '--copilot-otlp']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('only available for Claude Code');
      expect(await answers()).toEqual([]);
      process.exitCode = 0;
      await run(['consent', 'grant', '--yes', '--claude-otlp']);
      expect(process.exitCode ?? 0).toBe(0);
      expect(await answerOf()).toBe('yes');
    });

    it('asks for the recorded profile\'s login, so a proxy stopped by proxy stop still finds the signed-in account (EPMCDME-17925)', async () => {
      await run(['consent', 'grant', '--yes']);
      expect(identityMock).toHaveBeenCalledWith(expect.objectContaining({ source: 'background' }), { recordedProfile: true });
      await run(['consent', 'revoke']);
      expect(identityMock).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'background' }), { recordedProfile: true });
    });

    it('without a signed-in identity it refuses and does not write', async () => {
      identityMock.mockResolvedValue(null);
      await run(['consent', 'grant', '--yes']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('Sign in');
      expect(await answers()).toEqual([]);
    });

    it('with no background destination it refuses naming proxy connect', async () => {
      await rm(join(tempDir, 'background-destination.json'));
      await run(['consent', 'grant', '--yes']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('codemie proxy connect');
      expect(await answers()).toEqual([]);
    });

    it('with the local folder as the background destination and no login it refuses saying so, naming no proxy connect or sign-in', async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
      identityMock.mockResolvedValue(null);
      await run(['consent', 'grant', '--yes']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain(
        'The background destination is the local folder: the background proxy sends nothing to a CodeMie project. There is no project to answer for. Nothing was changed.'
      );
      const shown = said(err) + said(out) + notices();
      for (const step of ['codemie proxy connect', 'codemie profile login', 'Sign in']) expect(shown).not.toContain(step);
      expect(await answers()).toEqual([]);
    });

  });

  describe('revoke', () => {
    it('stores a no and removes the folder entry of the project root, as before', async () => {
      await seedFolder(work);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect((await store()).entries).toHaveLength(0);
      expect(notices()).toBe('');
    });

    it('a path stores a no, removes that folder\'s entry and prints the plain notice', async () => {
      await seedFolder(work);
      await seedFolder(join(work, 'sub'), 'Proj-B');
      await run(['consent', 'revoke', join(work, 'sub')]);
      expect(await answerOf()).toBe('no');
      expect((await store()).entries).toEqual([expect.objectContaining({ folder: work })]);
      expect(notices()).toContain('whole project');
    });

    it('--all stores a no, removes only the all-folders entry and prints the plain notice', async () => {
      await seedFolder(work);
      await seedAllFolders();
      await run(['consent', 'revoke', '--all']);
      expect(await answerOf()).toBe('no');
      const entries = (await store()).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0].all_folders).toBeUndefined();
      expect(notices()).toContain('whole project');
    });

    it('with nothing in work-consent.json it still stores the no', async () => {
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(said(out)).toContain('not reported');
    });

    it('with no daemon running it stops and deletes the held governed sessions of the project', async () => {
      const held = await seedHeld('held-1', 'proj-a', id);
      const other = await seedHeld('other-1', 'Proj-B', id);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(await held()).toBe(false);
      expect(await other()).toBe(true);
    });

    it('with a daemon alive it stops and deletes the held sessions before it returns', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1 });
      daemon.isDaemonAlive.mockResolvedValue(true);
      const held = await seedHeld('held-1', 'Proj-A', id);
      await run(['consent', 'revoke', '--all']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(await held()).toBe(false);
    });

    it('with a daemon alive a revoke, a grant and a resend in a row release nothing of the held session', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1 });
      daemon.isDaemonAlive.mockResolvedValue(true);
      const held = await seedHeld('held-1', 'Proj-A', id);

      await run(['consent', 'revoke']);
      await run(['consent', 'grant', '--yes']);
      await run(['resend', '--yes']);

      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('yes');
      expect(said(out)).toContain('Nothing to resend');
      expect(await held()).toBe(false);
      const rs = await import('@/agents/core/evidence/record-store.js');
      const { isStopped } = await import('@/agents/core/evidence/stop-marker.js');
      expect(await isStopped(rs.recordKey(id.api_identity, id.owner_hash, 'held-1'))).toBe(true);
    });

    it('a revoke, a grant and a resend in a row release nothing held in the destination\'s segment or in owner-pending', async () => {
      const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
      const segment = spoolSegment(destination);
      const held = await seedHeld('held-seg', 'Proj-A', id, segment);
      const pending = await seedPending('held-pend', 'Proj-A', id, segment);

      await run(['consent', 'revoke']);
      expect(await held()).toBe(false);
      expect(await pending()).toBe(0);
      await run(['consent', 'grant', '--yes']);
      await run(['resend', '--yes']);

      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('yes');
      expect(said(out)).toContain('Nothing to resend');
      const rs = await import('@/agents/core/evidence/record-store.js');
      const { stopReason } = await import('@/agents/core/evidence/stop-marker.js');
      for (const sessionId of ['held-seg', 'held-pend']) {
        expect(await stopReason(rs.recordKey(id.api_identity, id.owner_hash, sessionId)), sessionId).toBe('consent_revoked');
      }
    });

    it('a held session whose status cannot be read fails the revoke, and nothing of it is deleted', async () => {
      const held = await seedHeld('held-1', 'Proj-A', id);
      const paths = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
      await writeFile(paths.statusFile('held-1'), '{ broken');

      await run(['consent', 'revoke']);

      expect(process.exitCode).toBe(1);
      expect(await answerOf()).toBe('no');
      expect(await held()).toBe(true);
      expect(said(out)).toContain(`held-1: ${NOT_STOPPED}`);
      expect(said(out)).not.toContain('Consent withdrawn');
    });

    it('a session stopped with its files left is named with what removes them, and the revoke succeeds', async () => {
      refusal.walk = async () => [{ sessionId: 'held-1', outcome: 'files_left' }];
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(said(out)).toContain(`held-1: ${FILES_LEFT}`);
      expect(said(out)).toContain('Consent withdrawn');
    });

    it.each([
      ['a session that is not stopped', async (): Promise<WalkResult> => [{ sessionId: 'held-1', outcome: 'not_stopped' }], 'held-1'],
      ['a walk that did not run to its end', async (): Promise<WalkResult> => undefined, 'Held sessions of this project'],
    ])('%s fails the revoke and asks for a second run before a grant; the no stays recorded', async (_label, walk, subject) => {
      refusal.walk = walk;
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(1);
      expect(await answerOf()).toBe('no');
      expect(said(out)).toContain(`${subject}: ${NOT_STOPPED}`);
      expect(said(out)).not.toContain('Consent withdrawn');
    });

    it('a daemon state that cannot be read changes nothing of the revoke', async () => {
      daemon.readState.mockRejectedValue(new Error('state unreadable'));
      const held = await seedHeld('held-1', 'Proj-A', id);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(await held()).toBe(false);
      expect(said(out)).toContain('Consent withdrawn');
    });

    it('with a daemon that cannot enforce the no alive it replaces the daemon, deletes here, then confirms', async () => {
      const state = { pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' };
      daemon.readState.mockResolvedValue(state);
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      const held = await seedHeld('held-1', 'Proj-A', id);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect(await answerOf()).toBe('no');
      expect(await held()).toBe(false);
      expect(daemon.stopDaemon).toHaveBeenCalledTimes(1);
      expect(daemon.startFromState).toHaveBeenCalledWith(state, 1);
      expect(said(out)).toContain('Consent withdrawn');
      expect(said(out)).not.toContain('codemie proxy restart');
    });

    it('with a daemon that cannot enforce the no and does not start again it fails without the success line', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' });
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      daemon.startFromState.mockRejectedValue(new Error('spawn failed'));
      await seedHeld('held-1', 'Proj-A', id);
      await run(['consent', 'revoke']);
      expect(process.exitCode).not.toBe(0);
      expect(await answerOf()).toBe('no');
      expect(said(out)).not.toContain('Consent withdrawn');
    });

    it.each([
      ['a folder', (w: string) => ['consent', 'revoke', w], 1],
      ['--all', () => ['consent', 'revoke', '--all'], 0],
    ])('with no background destination %s revoke still removes the old agreement and says no answer was stored', async (_label, args, left) => {
      await rm(join(tempDir, 'background-destination.json'));
      await seedFolder(work);
      await seedAllFolders();
      await run(args(work));
      expect(process.exitCode).toBe(0);
      const entries = (await store()).entries;
      expect(entries).toHaveLength(1);
      expect(entries.filter((e) => e.all_folders === true)).toHaveLength(left);
      expect(await answers()).toEqual([]);
      expect(said(out)).toContain('No background destination');
      expect(said(out)).toContain('codemie proxy connect');
    });

    it('with the local folder as the background destination and no login it says no answer was stored and changes nothing, naming no proxy connect or sign-in', async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
      await seedFolder(work);
      identityMock.mockResolvedValue(null);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(0);
      expect((await store()).entries).toHaveLength(1);
      expect(await answers()).toEqual([]);
      expect(said(out)).toContain(
        'The background destination is the local folder: the background proxy sends nothing to a CodeMie project. No "no" was stored for a project. Nothing was changed.'
      );
      const shown = said(out) + said(err) + notices();
      for (const step of ['codemie proxy connect', 'codemie profile login', 'Sign in']) expect(shown).not.toContain(step);
    });

    it('an answers record that cannot be written still removes the old agreement, and the failure is reported', async () => {
      const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
      await writeFile(projectConsentPath(), '{ broken');
      await seedFolder(work);
      await run(['consent', 'revoke']);
      expect((await store()).entries).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('unreadable');
    });

    it('without a signed-in identity it refuses and removes nothing', async () => {
      await seedFolder(work);
      identityMock.mockResolvedValue(null);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('Sign in');
      expect((await store()).entries).toHaveLength(1);
    });

    it('--all with a path is rejected and nothing changes', async () => {
      await run(['consent', 'revoke', work, '--all']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('--all');
      expect(await answers()).toEqual([]);
    });
  });

  describe('the login must be the destination\'s (EPMCDME-17925)', () => {
    it.each([
      ['another owner', () => ({ ...id, owner_hash: 'b'.repeat(64) })],
      ['another backend', () => ({ ...id, api_identity: 'https://other.example.com' })],
    ])('a login of %s than the destination: grant and revoke refuse and write nothing', async (_label, login) => {
      await seedFolder(work);
      identityMock.mockResolvedValue(login());
      await run(['consent', 'grant', '--yes']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('background destination changed while this command ran. Nothing was changed');
      process.exitCode = 0;
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(1);
      expect(await answers()).toEqual([]);
      expect((await store()).entries).toHaveLength(1);
    });
  });

  describe('no login for the recorded profile, proxy stopped, no saved destination (EPMCDME-17925)', () => {
    beforeEach(async () => {
      const { storedDestinationPath } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await rm(storedDestinationPath(), { force: true });
      identityMock.mockResolvedValue(null);
      daemon.readConnectionRecord.mockResolvedValue({ version: 1, profile: 'old-work', updatedAt: '' });
    });

    it('revoke names the recorded profile and both commands that switch it, says nothing was changed and does not ask to sign in', async () => {
      await seedFolder(work);
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(1);
      const text = said(err);
      expect(text).toContain('No CodeMie login was found for profile "old-work"');
      expect(text).toContain('Nothing was changed');
      expect(text).toContain('codemie proxy start --profile <name>');
      expect(text).toContain('codemie proxy connect --profile <name>');
      expect(text).not.toContain('Sign in to CodeMie first');
      expect((await store()).entries).toHaveLength(1);
      expect(await answers()).toEqual([]);
    });

    it('with a daemon state (proxy running) the plain sign-in message stays', async () => {
      daemon.readState.mockResolvedValue({ pid: 1, startedAt: '', port: 1, profile: 'b' });
      await run(['consent', 'revoke']);
      expect(process.exitCode).toBe(1);
      expect(said(err)).toContain('Sign in to CodeMie first');
      expect(said(err)).not.toContain('old-work');
    });

    it('without a connection record the plain sign-in message stays', async () => {
      daemon.readConnectionRecord.mockResolvedValue(null);
      await run(['consent', 'revoke']);
      expect(said(err)).toContain('Sign in to CodeMie first');
    });
  });

  describe('list', () => {
    it('says so when there is nothing', async () => {
      await run(['consent', 'list']);
      expect(said(out)).toContain('No consent answers');
    });

    it('shows the answers and the old entries; an old all-folders entry is in effect only while no answer exists', async () => {
      await seedFolder(work);
      await seedAllFolders();
      await run(['consent', 'list']);
      expect(said(out)).toContain(`${work}  project Proj-A`);
      expect(said(out)).toMatch(/any repository .*in effect/);

      await run(['consent', 'grant', '--yes']);
      out.mockClear();
      await run(['consent', 'list']);
      expect(said(out)).toMatch(/project Proj-A .*yes/);
      expect(said(out)).toContain('any repository');
      expect(said(out)).not.toContain('in effect');
    });

    it('shows only the signed-in account\'s entries', async () => {
      await seedFolder(work);
      // Another account signed in, with its own destination: the list runs (no binding refusal) and filters by account.
      const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { answerKeyOf } = await import('@/agents/core/evidence/project-consent.js');
      const other = { ...destination, project: 'Proj-B', owner: 'b@example.com' };
      await writeStoredDestination(other);
      const { owner_hash, api_identity } = answerKeyOf(other);
      identityMock.mockResolvedValue({ owner_hash, api_identity });
      await connectFolderFor({ owner_hash, api_identity, project: 'Proj-B' }, join(work, 'sub'));
      await run(['consent', 'list']);
      expect(process.exitCode).toBe(0);
      expect(said(err)).toBe('');
      expect(said(out)).toContain('project Proj-B');
      expect(said(out)).not.toContain('Proj-A');
    });

    it('with the local folder as the background destination and no login it says there is no answer to list, naming no proxy connect or sign-in', async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
      identityMock.mockResolvedValue(null);
      await run(['consent', 'list']);
      expect(process.exitCode).toBe(0);
      expect(said(out)).toContain(
        'The background destination is the local folder: the background proxy sends nothing to a CodeMie project. There is no consent answer to list.'
      );
      const shown = said(out) + said(err) + notices();
      for (const step of ['codemie proxy connect', 'codemie profile login', 'Sign in']) expect(shown).not.toContain(step);
    });

    it('reports an unreadable store as an error, not as none', async () => {
      const { consentStorePath } = await import('@/agents/core/evidence/consent-store.js');
      await writeFile(consentStorePath(), '{ not json');
      await run(['consent', 'list']);
      expect(said(out)).not.toContain('No consent answers');
      expect(said(err)).toContain('cannot be read');
      expect(process.exitCode).toBe(1);
    });
  });

  it('grant --help and revoke --help list --all; the hidden deprecated aliases do not', async () => {
    const { createProxyAnalyticsCommand } = await import('../analytics-command.js');
    const consent = createProxyAnalyticsCommand().commands.find((c) => c.name() === 'consent')!;
    const help = (n: string) => consent.commands.find((c) => c.name() === n)!.helpInformation();
    expect(help('grant')).toContain('--all');
    expect(help('revoke')).toContain('--all');
    const analytics = createProxyAnalyticsCommand();
    for (const alias of ['connect-folder', 'disconnect-folder']) {
      expect(analytics.commands.find((c) => c.name() === alias)!.helpInformation()).not.toContain('--all');
    }
  });

  it('the deprecated connect-folder / disconnect-folder still work with one deprecation notice each', async () => {
    await seedFolder(work);
    await run(['connect-folder', work, '--yes']);
    expect(await answerOf()).toBe('yes');
    await run(['disconnect-folder', work]);
    expect(await answerOf()).toBe('no');
    expect((await store()).entries).toHaveLength(0);
    const deprecations = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('Deprecated:'));
    expect(deprecations).toHaveLength(2);
    expect(deprecations[0]).toContain('codemie proxy analytics consent grant');
    expect(deprecations[1]).toContain('codemie proxy analytics consent revoke');
  });
});
