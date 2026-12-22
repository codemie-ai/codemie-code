/**
 * `codemie proxy start --profile`: the connection record gets the folder the profile was loaded from, in the one write
 * that records the profile.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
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
  isOlderDaemon: vi.fn(async () => false),
  readConnectionRecord: vi.fn(),
  writeConnectionRecord: vi.fn(),
  writeConnectionPort: vi.fn(),
  seedConnectionRecord: vi.fn(),
}));
// The SSO login check and the client configs a start moves to their named keys.
vi.mock('../connect-orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connect-orchestrator.js')>()),
  verifySsoCredentials: vi.fn(),
  moveClientsToNamedKeys: vi.fn(),
}));
vi.mock('../analytics-project-report.js', () => ({ printAnalyticsProject: vi.fn() }));
vi.mock('../../skills/setup/sync.js', () => ({ syncRegisteredSkills: vi.fn() }));
vi.mock('../../skills/setup/sync-plugin.js', () => ({ syncPluginSkills: vi.fn() }));

type State = import('../daemon-manager.js').DaemonState;

const PROFILE = {
  provider: 'ai-run-sso', baseUrl: 'https://repo.example.com/api', codeMieUrl: 'https://repo.example.com', codeMieProject: 'Proj-W',
};
const RECORD = { version: 1 as const, profile: 'other', port: 4001, updatedAt: 'x' };

let home: string;

/** Profile `name` held by the working folder's config (`local`) or the global one; `running`: a daemon of it runs. */
async function arrange(name: string, scope: 'local' | 'global', running: State | null) {
  const { ConfigLoader } = await import('@/utils/config.js');
  const daemon = await import('../daemon-manager.js');
  vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation((async (dir: string) =>
    (scope === 'local' && dir === process.cwd() ? { name } : {})) as unknown as typeof ConfigLoader.loadLocalConfigProfile);
  vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockImplementation((async (asked: string) =>
    (scope === 'global' && asked === name ? { name } : {})) as unknown as typeof ConfigLoader.loadGlobalConfigProfile);
  vi.mocked(ConfigLoader.load).mockResolvedValue({ name, ...PROFILE } as Awaited<ReturnType<typeof ConfigLoader.load>>);
  vi.mocked(daemon.readConnectionRecord).mockResolvedValue(RECORD);
  const status = running ? { running: true, state: running } : { running: false, state: null };
  vi.mocked(daemon.readDaemonStatus).mockResolvedValue(status);
  vi.mocked(daemon.checkStatus).mockResolvedValue(status);
  vi.mocked(daemon.spawnDaemon).mockImplementation(async (opts) => ({
    pid: process.pid, port: opts.port ?? 4001, url: `http://127.0.0.1:${opts.port ?? 4001}`, profile: opts.profile,
    gatewayKey: 'gk', targetUrl: opts.targetUrl, provider: opts.provider, project: opts.project, startedAt: 'x',
  }));
  vi.mocked(daemon.writeConnectionRecord).mockResolvedValue(true);
  const { startProxy } = await import('../start.js');
  return { daemon, startProxy };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  home = await mkdtemp(join(tmpdir(), 'proxy-start-'));
  vi.stubEnv('CODEMIE_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await (await import('@/utils/logger.js')).logger.close();
  await rm(home, { recursive: true, force: true });
});

describe('startProxy --profile', () => {
  it('a profile of the working folder\'s config, no daemon running: the spawn records that folder, no write after it', async () => {
    const s = await arrange('work', 'local', null);

    await s.startProxy({ profile: 'work' });

    expect(vi.mocked(s.daemon.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'work', writeRecord: true, profileDir: process.cwd() });
    expect(s.daemon.writeConnectionRecord).not.toHaveBeenCalled();
  });

  it('a daemon of that profile already running: the record gets the working folder', async () => {
    const running: State = {
      pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', profile: 'work', gatewayKey: 'gk',
      targetUrl: PROFILE.baseUrl, provider: 'ai-run-sso', project: PROFILE.codeMieProject, startedAt: 'x',
    };
    const s = await arrange('work', 'local', running);

    await s.startProxy({ profile: 'work' });

    expect(s.daemon.spawnDaemon).not.toHaveBeenCalled();
    expect(s.daemon.writeConnectionRecord).toHaveBeenCalledWith(running, 'work', { profileDir: process.cwd() });
  });

  it('a global profile: the spawn records no folder (null)', async () => {
    const s = await arrange('g', 'global', null);

    await s.startProxy({ profile: 'g' });

    expect(vi.mocked(s.daemon.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'g', writeRecord: true, profileDir: null });
  });
});

describe('startProxy --profile over an ingest record', () => {
  it('is refused before anything changes: no daemon is stopped or spawned, the record is kept', async () => {
    const s = await arrange('work', 'local', null);
    const { writeIngestDestination, readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: true });

    await expect(s.startProxy({ profile: 'work' })).rejects.toThrow(/ingest URL/);

    expect(s.daemon.spawnDaemon).not.toHaveBeenCalled();
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect((await readBackgroundChoice()).kind).toBe('ingest');
  });
});
