/**
 * The consent step of `proxy connect`: `readConnectConsent` (the stored answer and the all-folders carry-over) and
 * `recordConnectConsent` (the answer written into the per-project record). Real stores over a temp home.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;

vi.mock('@/utils/paths.js', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths.js')>('@/utils/paths.js');
  return { ...actual, getCodemiePath: (...p: string[]) => join(tempDir, ...p), resolveHomeDir: (r = '') => join(tempDir, 'home', r) };
});

const daemon = vi.hoisted(() => ({ readState: vi.fn(), isDaemonAlive: vi.fn(), isOlderDaemon: vi.fn(), stopDaemon: vi.fn(), startFromState: vi.fn() }));
vi.mock('../daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readState: daemon.readState,
  isDaemonAlive: daemon.isDaemonAlive,
  isOlderDaemon: daemon.isOlderDaemon,
  stopDaemon: daemon.stopDaemon,
}));
vi.mock('../otlp-cold-start.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startFromState: daemon.startFromState,
}));

const destination = { project: 'Secret-Project-Name', environmentUrl: 'https://api.example.com', owner: 'u@example.com' };

describe('connect consent step', () => {
  let out: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tempDir = await realpath(await mkdtemp(join(tmpdir(), 'codemie-connect-consent-')));
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
    daemon.readState.mockReset().mockResolvedValue(null);
    daemon.isDaemonAlive.mockReset().mockResolvedValue(false);
    daemon.isOlderDaemon.mockReset().mockResolvedValue(false);
    // A stopped daemon reads as gone; the restarted one carries the consent protocol.
    daemon.stopDaemon.mockReset().mockImplementation(async () => { daemon.isDaemonAlive.mockResolvedValue(false); });
    daemon.startFromState.mockReset().mockImplementation(async (state: object) => ({ ...state, consentProtocol: 1 }));
  });
  afterEach(async () => {
    await (await import('@/utils/logger.js')).logger.close();
    vi.doUnmock('../daemon-lock.js');
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const printed = (): string[] => out.mock.calls.map(([line]) => stripAnsi(String(line)));
  const key = async () => (await import('@/agents/core/evidence/project-consent.js')).answerKeyOf(destination);
  const answers = async (): Promise<Array<Record<string, unknown>>> => {
    const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
    return readFile(projectConsentPath(), 'utf-8').then((s) => (JSON.parse(s) as { answers: Array<Record<string, unknown>> }).answers, () => []);
  };
  const workConsentFile = (): string => join(tempDir, 'work-consent.json');

  /** A held governed background session of `project` at the spool root (record, hold, hooks bytes). */
  const seedHeld = async (sessionId: string, project: string, ident: { api_identity: string; owner_hash: string }): Promise<() => Promise<boolean>> => {
    const rs = await import('@/agents/core/evidence/record-store.js');
    const paths = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
    const statusMod = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
    const key = rs.recordKey(ident.api_identity, ident.owner_hash, sessionId);
    await rs.createOrRead(key, {
      session_id: sessionId, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven', project,
      project_source: 'none', api_identity: ident.api_identity, owner_hash: ident.owner_hash, funding_route: 'subscription', negotiate_publication: true, collection_generation: 0,
    });
    await mkdir(paths.spoolRoot(), { recursive: true });
    await writeFile(paths.streamFile(sessionId, 'hooks'), `{"session_id":"${sessionId}"}\n`);
    const status = statusMod.createStatus();
    status.holds = { session: { reason: 'work_consent_required', since: Date.now() } };
    await statusMod.writeStatus(sessionId, status);
    return async () => (await readFile(paths.streamFile(sessionId, 'hooks'), 'utf-8').then(() => true, () => false));
  };

  describe('recordConnectConsent', () => {
    it('a yes is written for the destination\'s key and the line names neither project nor folder', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'yes');

      expect(result.ok).toBe(true);
      expect(await answers()).toEqual([expect.objectContaining({ ...(await key()), answer: 'yes' })]);
      expect(printed()).toEqual([
        '✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder (applies to new sessions only).',
        '  Sessions already held for lack of consent: codemie proxy analytics resend',
      ]);
      expect(printed().join('\n')).not.toContain('Secret-Project-Name');
    });

    it('a no is written and the line says these sessions are not reported, with the one grant command', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'no');

      expect(result.ok).toBe(true);
      expect(await answers()).toEqual([expect.objectContaining({ answer: 'no' })]);
      expect(printed()).toEqual([
        '  Analytics from personal Claude subscriptions are not reported for this project — run: codemie proxy analytics consent grant',
      ]);
    });

    it('a no stops and deletes the held governed sessions of that project when no daemon runs; others are kept', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');
      const k = await key();
      const held = await seedHeld('held-1', 'secret-project-name', k);
      const other = await seedHeld('other-1', 'Other-Project', k);

      expect((await recordConnectConsent(k, 'no')).ok).toBe(true);

      expect(await held()).toBe(false);
      expect(await other()).toBe(true);
      const rs = await import('@/agents/core/evidence/record-store.js');
      const { isStopped } = await import('@/agents/core/evidence/stop-marker.js');
      expect(await isStopped(rs.recordKey(k.api_identity, k.owner_hash, 'held-1'))).toBe(true);
    });

    it('with a daemon alive a no only records the answer; the held sessions are left to its next tick', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1 });
      daemon.isDaemonAlive.mockResolvedValue(true);
      const { recordConnectConsent } = await import('../connect-consent.js');
      const k = await key();
      const held = await seedHeld('held-1', 'Secret-Project-Name', k);

      expect((await recordConnectConsent(k, 'no')).ok).toBe(true);

      expect(await answers()).toEqual([expect.objectContaining({ answer: 'no' })]);
      expect(await held()).toBe(true);
    });

    it('a live daemon that cannot enforce the no is stopped, the held sessions deleted here, and the current daemon started from its state', async () => {
      const state = { pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' };
      daemon.readState.mockResolvedValue(state);
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      let answersAtStop: Array<Record<string, unknown>> | undefined;
      daemon.stopDaemon.mockImplementation(async () => {
        answersAtStop = await answers();
        daemon.isDaemonAlive.mockResolvedValue(false);
      });
      const { recordConnectConsent } = await import('../connect-consent.js');
      const k = await key();
      const held = await seedHeld('held-1', 'Secret-Project-Name', k);

      expect((await recordConnectConsent(k, 'no')).ok).toBe(true);

      expect(await held()).toBe(false);
      expect(daemon.stopDaemon).toHaveBeenCalledTimes(1);
      // Killed, not sent SIGTERM: an older daemon's shutdown flush would send under the kept all-folders consent.
      expect(daemon.stopDaemon).toHaveBeenCalledWith({ graceful: false });
      // The "no" is stored only once the daemon that ignores it is gone.
      expect(answersAtStop).toEqual([]);
      expect(await answers()).toEqual([expect.objectContaining({ answer: 'no' })]);
      expect(daemon.startFromState).toHaveBeenCalledWith(state, 1);
      expect(daemon.stopDaemon.mock.invocationCallOrder[0]).toBeLessThan(daemon.startFromState.mock.invocationCallOrder[0]);
      expect(printed().some((line) => line.includes('codemie proxy restart'))).toBe(false);
    });

    it('a daemon that cannot enforce the no and does not start again is a failed result with the reason', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' });
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      daemon.startFromState.mockRejectedValue(new Error('spawn failed'));
      const { recordConnectConsent } = await import('../connect-consent.js');
      const k = await key();
      await seedHeld('held-1', 'Secret-Project-Name', k);

      const result = await recordConnectConsent(k, 'no');

      expect(result.ok).toBe(false);
      expect(result.error).toContain('spawn failed');
    });

    it('a daemon that cannot enforce the no and cannot be stopped is a failed result', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' });
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      daemon.stopDaemon.mockResolvedValue(undefined);
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'no');

      expect(result.ok).toBe(false);
      expect(result.error).toContain('could not be stopped');
      expect(daemon.startFromState).not.toHaveBeenCalled();
      expect(await answers()).toEqual([]);
    });

    it('a daemon that cannot enforce the no and a daemon lock that times out: a failed result, no answer stored, the daemon untouched', async () => {
      daemon.readState.mockResolvedValue({ pid: 4242, startedAt: new Date().toISOString(), port: 1, targetUrl: 'https://api.example.com', provider: 'ai-run-sso' });
      daemon.isDaemonAlive.mockResolvedValue(true);
      daemon.isOlderDaemon.mockResolvedValue(true);
      const { DaemonLockError } = await import('../daemon-lock.js');
      vi.doMock('../daemon-lock.js', async (importOriginal) => ({
        ...(await importOriginal<object>()),
        withDaemonLock: async () => { throw new DaemonLockError(); },
      }));
      const { recordConnectConsent } = await import('../connect-consent.js');
      const k = await key();
      const held = await seedHeld('held-1', 'Secret-Project-Name', k);

      const result = await recordConnectConsent(k, 'no');

      expect(result.ok).toBe(false);
      expect(await answers()).toEqual([]);
      expect(await held()).toBe(true);
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
    });

    it('a write that fails (unreadable record) is a failed result naming the command, the file untouched', async () => {
      const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
      await writeFile(projectConsentPath(), '{ broken');
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'yes');

      expect(result.ok).toBe(false);
      expect(printed()[0]).toMatch(/^ {2}Could not record the answer about analytics from personal Claude subscriptions: .*unreadable/);
      expect(printed()[1]).toBe('  the answer was not recorded — run: codemie proxy analytics consent grant');
      expect(await readFile(projectConsentPath(), 'utf-8')).toBe('{ broken');
    });

    it('a connect never writes work-consent.json', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');
      await recordConnectConsent(await key(), 'yes');
      await expect(readFile(workConsentFile(), 'utf-8')).rejects.toThrow();
    });
  });

  describe('readConnectConsent', () => {
    it('none stored and no old entry: none, no carry-over', async () => {
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(await key())).toEqual({ kind: 'none', carryOver: false });
    });

    it.each(['yes', 'no'] as const)('a stored %s is returned as it is', async (answer) => {
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer(await key(), answer);
      const { readConnectConsent } = await import('../connect-consent.js');
      expect((await readConnectConsent(await key())).kind).toBe(answer);
    });

    it('an old all-folders entry of the same owner and environment is a carry-over; a folder entry is not', async () => {
      const k = await key();
      const { connectAllFolders, connectFolder } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
      const { mkdir } = await import('node:fs/promises');
      const folder = join(tempDir, 'repo');
      await mkdir(folder, { recursive: true });
      await connectFolder({ owner_hash: k.owner_hash, api_identity: k.api_identity, project: k.project }, folder);
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: false });

      await connectAllFolders({ owner_hash: 'b'.repeat(64), api_identity: k.api_identity });
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: false });

      await connectAllFolders({ owner_hash: k.owner_hash, api_identity: k.api_identity });
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: true });
    });

    it('an answer wins over the old all-folders entry', async () => {
      const k = await key();
      const { connectAllFolders } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
      await connectAllFolders({ owner_hash: k.owner_hash, api_identity: k.api_identity });
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer(k, 'no');
      const { readConnectConsent } = await import('../connect-consent.js');
      expect((await readConnectConsent(k)).kind).toBe('no');
    });

    it('an unreadable answers record is unreadable', async () => {
      const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
      await writeFile(projectConsentPath(), '{ broken');
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(await key())).toEqual({ kind: 'unreadable' });
    });
  });

  it('printStoredNoLine prints the not-reported line with the grant command', async () => {
    const { printStoredNoLine } = await import('../connect-consent.js');
    printStoredNoLine();
    expect(printed()).toEqual([
      '  Analytics from personal Claude subscriptions are not reported for this project — run: codemie proxy analytics consent grant',
    ]);
  });
});
