/**
 * `codemie proxy restart`, running or stopped: the profile is loaded from the folder it resolves in, the project rule
 * keeps the daemon's project, and the connection record gets the folder only for `--profile`.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    load: vi.fn(),
    getActiveProfileName: vi.fn(),
    loadLocalConfigProfile: vi.fn(),
    loadGlobalConfigProfile: vi.fn(),
  },
}));
// The daemon process and the record are the boundary: a stand-in spawn answers the state the daemon would write.
vi.mock('../daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-manager.js')>()),
  readDaemonStatus: vi.fn(),
  checkStatus: vi.fn(),
  stopDaemon: vi.fn(),
  spawnDaemon: vi.fn(),
  readConnectionRecord: vi.fn(),
  writeConnectionRecord: vi.fn(),
}));
// The SSO login check and the client configs a restart moves to their named keys.
vi.mock('../connect-orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connect-orchestrator.js')>()),
  verifySsoCredentials: vi.fn(),
  moveClientsToNamedKeys: vi.fn(),
}));
// Observed, not replaced: which folder the daemon's identity is reported for.
vi.mock('@/agents/core/launch-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/core/launch-identity.js')>();
  return { ...actual, reportDaemonProfileIdentity: vi.fn(actual.reportDaemonProfileIdentity) };
});
vi.mock('../analytics-project-report.js', () => ({ printAnalyticsProject: vi.fn() }));
vi.mock('../../skills/setup/sync.js', () => ({ syncRegisteredSkills: vi.fn() }));
vi.mock('../../skills/setup/sync-plugin.js', () => ({ syncPluginSkills: vi.fn() }));

type State = import('../daemon-manager.js').DaemonState;

const RUNNING: State = {
  pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', profile: 'work', gatewayKey: 'gk',
  targetUrl: 'https://old.example.com/api', provider: 'ai-run-sso', project: 'Proj-R', projectBinding: 'local', startedAt: 'x',
};
const WORK = {
  name: 'work', provider: 'ai-run-sso', baseUrl: 'https://repo.example.com/api', codeMieUrl: 'https://repo.example.com', codeMieProject: 'Proj-W',
};

let home: string;
let repo: string;

/**
 * `work` is held by the config of each folder of `holders`; `load` answers it (as `config`) from those folders alone.
 * `running` false: no daemon runs.
 */
async function arrange(holders: string[], record: Record<string, unknown> | null, running = true, config: typeof WORK = WORK) {
  const { ConfigLoader } = await import('@/utils/config.js');
  const daemon = await import('../daemon-manager.js');
  vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation((async (dir: string) =>
    (holders.includes(dir) ? { name: 'work' } : {})) as unknown as typeof ConfigLoader.loadLocalConfigProfile);
  vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'default' } as Awaited<ReturnType<typeof ConfigLoader.loadGlobalConfigProfile>>);
  vi.mocked(ConfigLoader.load).mockImplementation((async (dir: string) =>
    (holders.includes(dir) ? config : { name: 'default' })) as unknown as typeof ConfigLoader.load);
  vi.mocked(daemon.readConnectionRecord).mockResolvedValue(record as Awaited<ReturnType<typeof daemon.readConnectionRecord>>);
  const status = running ? { running: true, state: RUNNING } : { running: false, state: null };
  vi.mocked(daemon.readDaemonStatus).mockResolvedValue(status);
  vi.mocked(daemon.checkStatus).mockResolvedValue(status);
  vi.mocked(daemon.spawnDaemon).mockImplementation(async (opts) => ({
    ...RUNNING, profile: opts.profile, targetUrl: opts.targetUrl, project: opts.project, port: opts.port ?? RUNNING.port,
  }));
  vi.mocked(daemon.writeConnectionRecord).mockResolvedValue(true);
  const { restartProxy } = await import('../restart.js');
  const { reportDaemonProfileIdentity } = await import('@/agents/core/launch-identity.js');
  return { daemon, restartProxy, reportDaemonProfileIdentity };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  home = await mkdtemp(join(tmpdir(), 'proxy-restart-'));
  repo = join(home, 'repo');
  vi.stubEnv('CODEMIE_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await (await import('@/utils/logger.js')).logger.close();
  await rm(home, { recursive: true, force: true });
});

describe('restartProxy of a running daemon', () => {
  it('a state profile the working folder does not find, the record\'s folder does: respawned on that profile, the project kept', async () => {
    const s = await arrange([repo], { version: 1, profile: 'work', profileDir: repo, updatedAt: 'x' });

    await s.restartProxy({});

    const [spawned] = vi.mocked(s.daemon.spawnDaemon).mock.calls[0];
    expect(spawned).toMatchObject({ targetUrl: 'https://repo.example.com/api', project: 'Proj-R', profile: 'work' });
    // A record and no --profile: the record is not written at all, so its profileDir stays.
    expect(s.daemon.writeConnectionRecord).not.toHaveBeenCalled();
    expect(s.reportDaemonProfileIdentity).toHaveBeenCalledWith(expect.objectContaining({ name: 'work' }), 'proxy', repo);
  });

  it('--profile in a folder whose config holds it: the record gets that folder', async () => {
    const s = await arrange([process.cwd()], { version: 1, profile: 'work', updatedAt: 'x' });

    await s.restartProxy({ profile: 'work' });

    expect(vi.mocked(s.daemon.spawnDaemon).mock.calls[0][0]).toMatchObject({ targetUrl: 'https://repo.example.com/api' });
    expect(s.daemon.writeConnectionRecord).toHaveBeenCalledWith(expect.objectContaining({ profile: 'work' }), 'work', { profileDir: process.cwd() });
  });

  it('a state profile found nowhere with a destination stored: the profile built from it, the project kept', async () => {
    await writeFile(join(home, 'background-destination.json'), JSON.stringify({
      version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
      loginUrl: 'https://x.example.com', savedAt: 1,
    }));
    const s = await arrange([], { version: 1, profile: 'work', updatedAt: 'x' });

    await s.restartProxy({});

    expect(vi.mocked(s.daemon.spawnDaemon).mock.calls[0][0]).toMatchObject({
      targetUrl: 'https://x.example.com/code-assistant-api', provider: 'ai-run-sso', project: 'Proj-R',
    });
  });
});

describe('restartProxy with no daemon running', () => {
  it('the record\'s profile the working folder does not find, the record\'s folder does: started on that profile', async () => {
    const s = await arrange([repo], { version: 1, profile: 'work', profileDir: repo, updatedAt: 'x' }, false, { ...WORK, codeMieProject: 'Proj-R' });

    await s.restartProxy({});

    expect(vi.mocked(s.daemon.spawnDaemon).mock.calls[0][0]).toMatchObject({
      targetUrl: 'https://repo.example.com/api', project: 'Proj-R', profile: 'work',
    });
    expect(s.reportDaemonProfileIdentity).toHaveBeenCalledWith(expect.objectContaining({ name: 'work' }), 'proxy', repo);
    expect(s.daemon.writeConnectionRecord).not.toHaveBeenCalled();
  });
});

describe('restartProject', () => {
  it('a daemon started from a repository config, no --profile: the state\'s project and binding, whatever was resolved', async () => {
    const { restartProject } = await import('../restart.js');

    expect(restartProject({ project: 'Proj-R', projectBinding: 'local' }, {}, 'Proj-W', 'own')).toEqual({
      project: 'Proj-R', projectBinding: 'local',
    });
  });
});
