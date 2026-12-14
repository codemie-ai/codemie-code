/**
 * `codemie proxy analytics consent revoke` against a live daemon that reports this CLI's own version but cannot enforce
 * the project-level "no" (its state has no consent protocol marker). The real `readState` / `isDaemonAlive` /
 * `isOlderDaemon` path runs over a temp home; only the daemon replacement (`stopDaemon`, `startFromState`) is mocked.
 * The daemon is killed (`graceful: false`) before the "no" is stored, so no refusal is recorded while it can still send.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string | undefined;
let work: string;
const identityMock = vi.fn();
const promptMock = vi.fn();

vi.mock('@/utils/paths.js', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths.js')>('@/utils/paths.js');
  return {
    ...actual,
    getCodemieHome: () => tempDir as string,
    getCodemiePath: (...p: string[]) => join(tempDir as string, ...p),
    resolveHomeDir: (r = '') => join(tempDir as string, 'home', r),
  };
});
vi.mock('@/utils/project-root.js', () => ({ resolveProjectRoot: () => work }));
vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: identityMock }));
vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));
const replace = vi.hoisted(() => ({ stopDaemon: vi.fn(), startFromState: vi.fn() }));
vi.mock('../daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stopDaemon: replace.stopDaemon,
}));
vi.mock('../otlp-cold-start.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startFromState: replace.startFromState,
}));

const destination = { project: 'Proj-A', environmentUrl: 'https://api.example.com', owner: 'u@example.com', loginUrl: 'https://api.example.com' };

describe('consent revoke with a same-version daemon that has no consent protocol marker', () => {
  let out: ReturnType<typeof vi.spyOn>;
  let tty: boolean | undefined;
  let id: { api_identity: string; owner_hash: string };
  let version: string;

  beforeEach(async () => {
    // One home for the file: daemon-manager's state path is fixed when the original module first loads.
    tempDir ??= await realpath(await mkdtemp(join(tmpdir(), 'codemie-consent-incompat-')));
    await mkdir(tempDir, { recursive: true });
    work = join(tempDir, 'repo');
    await mkdir(join(work, 'sub'), { recursive: true });
    const { answerKeyOf } = await import('@/agents/core/evidence/project-consent.js');
    const { owner_hash, api_identity } = answerKeyOf(destination);
    id = { owner_hash, api_identity };
    identityMock.mockReset().mockResolvedValue(id);
    promptMock.mockReset();
    replace.stopDaemon.mockReset().mockImplementation(async () => {
      await unlink(join(tempDir as string, 'proxy-daemon.json')).catch(() => undefined);
      return true;
    });
    replace.startFromState.mockReset().mockImplementation(async (state: object) => ({ ...state, consentProtocol: 1 }));
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    tty = process.stdin.isTTY;
    process.exitCode = 0;
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeStoredDestination(destination);
    const { getCurrentCliVersion } = await import('@/utils/cli-updater.js');
    version = (await getCurrentCliVersion()) as string;
    expect(version).toBeTruthy();
    const { writeState, daemonStartedAt } = await import('../daemon-manager.js');
    // The test process stands in for the daemon: `isDaemonAlive` judges it alive for real.
    await writeState({
      pid: process.pid, startedAt: daemonStartedAt(), port: 1, url: 'http://127.0.0.1:1', profile: 'default',
      gatewayKey: 'codemie-proxy', targetUrl: 'https://api.example.com', provider: 'ai-run-sso', version,
    });
  });
  afterEach(async () => {
    await (await import('@/utils/logger.js')).logger.close();
    process.stdin.isTTY = tty as boolean;
    process.exitCode = 0;
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(tempDir as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const run = async (args: string[]) => {
    const { createProxyAnalyticsCommand } = await import('../analytics-command.js');
    await createProxyAnalyticsCommand().parseAsync(args, { from: 'user' });
  };
  const answerOf = async (): Promise<string | undefined> => {
    const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
    const answers = await readFile(projectConsentPath(), 'utf-8').then((s) => (JSON.parse(s) as { answers: Array<Record<string, unknown>> }).answers, () => []);
    return answers[0]?.answer as string | undefined;
  };
  const said = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.flat().join(' ');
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

  it('stops the daemon, deletes the held session, starts the current daemon from the old state, then confirms', async () => {
    const held = await seedHeld('held-1', 'Proj-A', id);
    let answerAtStop: string | undefined = 'unset';
    replace.stopDaemon.mockImplementation(async () => {
      answerAtStop = await answerOf();
      await unlink(join(tempDir as string, 'proxy-daemon.json')).catch(() => undefined);
      return true;
    });
    await run(['consent', 'revoke']);
    expect(replace.stopDaemon).toHaveBeenCalledTimes(1);
    expect(replace.stopDaemon).toHaveBeenCalledWith({ graceful: false });
    expect(answerAtStop).toBeUndefined();
    expect(await answerOf()).toBe('no');
    expect(replace.startFromState).toHaveBeenCalledWith(expect.objectContaining({ version }), 1);
    expect(replace.stopDaemon.mock.invocationCallOrder[0]).toBeLessThan(replace.startFromState.mock.invocationCallOrder[0]);
    expect(await held()).toBe(false);
    expect(said(out)).toContain('Consent withdrawn');
    expect(process.exitCode).toBe(0);
  });

  it('a live local daemon with no consent protocol is neither stopped nor started, and no older-daemon line is printed', async () => {
    const { writeState, daemonStartedAt } = await import('../daemon-manager.js');
    await writeState({
      pid: process.pid, startedAt: daemonStartedAt(), port: 1, url: 'http://127.0.0.1:1', profile: '',
      gatewayKey: 'codemie-proxy', mode: 'local', version,
    });
    await run(['consent', 'revoke']);
    expect(replace.stopDaemon).not.toHaveBeenCalled();
    expect(replace.startFromState).not.toHaveBeenCalled();
    expect(said(out)).not.toContain('started by an older CLI');
    expect(said(out)).not.toContain('codemie proxy start');
    expect(await answerOf()).toBe('no');
  });

  it('prints no success line and fails when the current daemon does not start again', async () => {
    replace.startFromState.mockRejectedValue(new Error('spawn failed'));
    await seedHeld('held-1', 'Proj-A', id);
    await run(['consent', 'revoke']);
    expect(said(out)).not.toContain('Consent withdrawn');
    expect(process.exitCode).not.toBe(0);
    expect(await answerOf()).toBe('no');
  });
});
