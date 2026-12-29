/**
 * Hook cold start through the real daemon-manager: the agent's protocol channel stays clean
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const AGENT = 'claude-code-otlp';

vi.mock('../../../../utils/config.js', () => ({
  ConfigLoader: { getActiveProfileName: vi.fn(), load: vi.fn(), loadLocalConfigProfile: vi.fn(), loadGlobalConfigProfile: vi.fn() },
}));
vi.mock('../../../../providers/plugins/sso/auth/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuth: vi.fn().mockResolvedValue({ type: 'jwt', token: 't', apiUrl: 'https://codemie.example.invalid', url: 'https://codemie.example.invalid' }),
}));
vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  spawnDetached: vi.fn(),
}));
vi.mock('../connectors/desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/desktop.js')>()),
  readDesktopGateway: vi.fn(async () => null),
}));
// Observed, not replaced: which folder the daemon's identity is reported for.
vi.mock('../../../../agents/core/launch-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agents/core/launch-identity.js')>();
  return { ...actual, reportDaemonProfileIdentity: vi.fn(actual.reportDaemonProfileIdentity) };
});

describe('ensureOtlpProxy reaching spawnDaemon', () => {
  let home: string;
  let outputSpies: Array<ReturnType<typeof vi.spyOn>>;
  const realHome = process.env.HOME;
  const realUserProfile = process.env.USERPROFILE;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'codemie-hook-cold-start-'));
    process.env.CODEMIE_HOME = home;
    // Claude Code's settings (the OTLP endpoint port) are read from the home directory.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // The cold start starts only on the profile `proxy connect` recorded: there is no working-directory fallback.
    writeFileSync(join(home, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: 'work', updatedAt: 'x' }), 'utf-8');
    vi.resetModules();
    outputSpies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CODEMIE_HOME;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    if (realUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = realUserProfile;
    rmSync(home, { recursive: true, force: true });
  });

  it('runs under the temporary home', () => {
    expect(homedir()).toBe(home);
  });

  it('writes nothing to stdout or stderr, logs the spawn and the profile, and records the profile and port with no identity', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { spawnDetached } = await import('@/utils/processes.js');
    const { logger } = await import('../../../../utils/logger.js');

    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const status = vi.spyOn(logger, 'status').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'success').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);

    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'work' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work',
      provider: 'ai-run-sso',
      baseUrl: 'https://x.example.com/api',
      codeMieUrl: 'https://x.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    // The daemon process writes its state file once it is up; do the same for the stub.
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
      const arg = (name: string): string => args[args.indexOf(name) + 1];
      writeFileSync(arg('--state-file'), JSON.stringify({
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: arg('--profile'),
        gatewayKey: arg('--gateway-key'),
        targetUrl: arg('--target-url'),
        provider: arg('--provider'),
        startedAt: new Date().toISOString(),
      }), 'utf-8');
      return process.pid;
    }) as unknown as typeof spawnDetached);

    await ensureOtlpProxy(AGENT);

    expect(spawnDetached).toHaveBeenCalledTimes(1);
    const args = vi.mocked(spawnDetached).mock.calls[0][1] as string[];
    expect(args).not.toContain('--client-type');
    expect(args).not.toContain('--telemetry-mode');
    for (const spy of outputSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(debug.mock.calls.some(call => call[0] === '[daemon-manager] Spawning daemon')).toBe(true);
    expect(status).toHaveBeenCalledWith('Starting proxy (profile: work)...');
    const record = JSON.parse(readFileSync(join(home, 'proxy-connection.json'), 'utf-8'));
    expect(record).toMatchObject({ version: 1, profile: 'work', port: 4001 });
    expect(record).not.toHaveProperty('clientType');
  });

  it('starts with no identity on Claude Desktop\'s gateway port when nothing else names one, writing nothing to stdout or stderr', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { spawnDetached } = await import('@/utils/processes.js');
    const { readDesktopGateway } = await import('../connectors/desktop.js');
    const { logger } = await import('../../../../utils/logger.js');
    for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
      vi.spyOn(logger, method).mockImplementation(() => undefined);
    }

    vi.mocked(readDesktopGateway).mockResolvedValueOnce({ port: 4005 });
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'work' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work',
      provider: 'ai-run-sso',
      baseUrl: 'https://x.example.com/api',
      codeMieUrl: 'https://x.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    let spawnArgs: string[] = [];
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
      spawnArgs = args;
      const arg = (name: string): string => args[args.indexOf(name) + 1];
      writeFileSync(arg('--state-file'), JSON.stringify({
        pid: process.pid,
        port: Number(arg('--port')),
        url: `http://127.0.0.1:${arg('--port')}`,
        profile: arg('--profile'),
        gatewayKey: arg('--gateway-key'),
        startedAt: new Date().toISOString(),
      }), 'utf-8');
      return process.pid;
    }) as unknown as typeof spawnDetached);

    await ensureOtlpProxy(AGENT);

    const arg = (name: string): string => spawnArgs[spawnArgs.indexOf(name) + 1];
    expect(arg('--port')).toBe('4005');
    expect(spawnArgs).not.toContain('--client-type');
    expect(spawnArgs).not.toContain('--telemetry-mode');
    for (const spy of outputSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    const record = JSON.parse(readFileSync(join(home, 'proxy-connection.json'), 'utf-8'));
    expect(record).toMatchObject({ profile: 'work', port: 4005 });
    expect(record).not.toHaveProperty('clientType');
    expect(record).not.toHaveProperty('telemetryMode');
  });

  it('looks up the credentials of the profile provider, not a hard-coded one', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { resolveSSOAuth } = await import('../../../../providers/plugins/sso/auth/index.js');
    const { logger } = await import('../../../../utils/logger.js');
    // An unstubbed logger opens a log file under the temporary home; Windows cannot delete it while open.
    for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
      vi.spyOn(logger, method).mockImplementation(() => undefined);
    }
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'work' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work',
      provider: 'custom-sso',
      baseUrl: 'https://x.example.com/api',
      codeMieUrl: 'https://x.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await ensureOtlpProxy(AGENT);

    expect(resolveSSOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'custom-sso' })
    );
  });

  it('with no connection record starts nothing: the working directory profile is not a fallback', async () => {
    rmSync(join(home, 'proxy-connection.json'));
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { spawnDetached } = await import('@/utils/processes.js');
    const { logger } = await import('../../../../utils/logger.js');
    for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
      vi.spyOn(logger, method).mockImplementation(() => undefined);
    }
    vi.mocked(spawnDetached).mockClear();
    vi.mocked(ConfigLoader.load).mockClear();
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue('work');

    await ensureOtlpProxy(AGENT);

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(ConfigLoader.load).not.toHaveBeenCalled();
  });

  it('a deleted profile with a project record: started from the record with no --project; sessions wait for the record\'s login', async () => {
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({
      version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
      loginUrl: 'https://x.example.com', savedAt: 1,
    }));
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { resolveSSOAuth } = await import('../../../../providers/plugins/sso/auth/index.js');
    const { spawnDetached } = await import('@/utils/processes.js');
    const { logger } = await import('../../../../utils/logger.js');
    for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
      vi.spyOn(logger, method).mockImplementation(() => undefined);
    }
    // The recorded profile `work` is in neither config: a legacy global config answers `default` for any name.
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({} as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
    vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'default' } as Awaited<ReturnType<typeof ConfigLoader.loadGlobalConfigProfile>>);
    // No login is stored for the record's environment.
    vi.mocked(resolveSSOAuth).mockResolvedValue(null as unknown as Awaited<ReturnType<typeof resolveSSOAuth>>);
    let spawnArgs: string[] = [];
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
      spawnArgs = args;
      const arg = (name: string): string => args[args.indexOf(name) + 1];
      writeFileSync(arg('--state-file'), JSON.stringify({
        pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', profile: arg('--profile'),
        gatewayKey: arg('--gateway-key'), targetUrl: arg('--target-url'), provider: arg('--provider'), startedAt: 'x',
      }), 'utf-8');
      return process.pid;
    }) as unknown as typeof spawnDetached);

    await ensureOtlpProxy(AGENT);

    const arg = (name: string): string => spawnArgs[spawnArgs.indexOf(name) + 1];
    expect(arg('--target-url')).toBe('https://x.example.com/code-assistant-api');
    expect(arg('--provider')).toBe('ai-run-sso');
    expect(arg('--profile')).toBe('work');
    expect(arg('--sync-api-url')).toBe('https://x.example.com/code-assistant-api');
    expect(arg('--sync-codemie-url')).toBe('https://x.example.com');
    expect(spawnArgs).not.toContain('--project');

    // A hook of a session the daemon cannot forward for want of the login holds it under the record's segment.
    const { enqueuePendingOwner } = await import('@/agents/core/evidence/owner-pending.js');
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { projectSessionLines, renderSessionLines } = await import('../session-lines.js');
    const fp = spoolSegment({ environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid' });
    expect(await enqueuePendingOwner({
      fp, agentName: AGENT, api_identity: 'x', session_id: 's-1', fields: { project: 'Proj-A' } as never, events: [],
    })).toBe(true);
    const [line] = renderSessionLines(await projectSessionLines(), { doctor: false });
    expect(line).toContain('Waiting for login');
    expect(line).toContain('codemie profile login --url https://x.example.com');
  });

  it('a recorded profile with no baseUrl and a project record: started from the record with no --project', async () => {
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({
      version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
      loginUrl: 'https://x.example.com', savedAt: 1,
    }));
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { spawnDetached } = await import('@/utils/processes.js');
    const { logger } = await import('../../../../utils/logger.js');
    for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
      vi.spyOn(logger, method).mockImplementation(() => undefined);
    }
    // The recorded profile `work` is found, but holds no address to send to.
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'work' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
    vi.mocked(ConfigLoader.load).mockResolvedValue({ name: 'work', provider: 'ai-run-sso' } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    let spawnArgs: string[] = [];
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
      spawnArgs = args;
      const arg = (name: string): string => args[args.indexOf(name) + 1];
      writeFileSync(arg('--state-file'), JSON.stringify({
        pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', profile: arg('--profile'),
        gatewayKey: arg('--gateway-key'), targetUrl: arg('--target-url'), provider: arg('--provider'), startedAt: 'x',
      }), 'utf-8');
      return process.pid;
    }) as unknown as typeof spawnDetached);

    await ensureOtlpProxy(AGENT);

    const arg = (name: string): string => spawnArgs[spawnArgs.indexOf(name) + 1];
    expect(arg('--target-url')).toBe('https://x.example.com/code-assistant-api');
    expect(arg('--profile')).toBe('work');
    expect(spawnArgs).not.toContain('--project');
  });

  describe('a recorded profile the working folder does not find, with the record\'s folder', () => {
    const repo = (): string => join(home, 'repo');

    /** Records `work` with the repo folder, stores a destination and stubs the spawn; answers the spawn arguments. */
    async function arrangeRecordedFolder(folderProfile: string | undefined): Promise<() => string[]> {
      writeFileSync(join(home, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: 'work', profileDir: repo(), updatedAt: 'x' }), 'utf-8');
      writeFileSync(join(home, 'background-destination.json'), JSON.stringify({
        version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
        loginUrl: 'https://x.example.com', savedAt: 1,
      }));
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const { spawnDetached } = await import('@/utils/processes.js');
      const { logger } = await import('../../../../utils/logger.js');
      for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
        vi.spyOn(logger, method).mockImplementation(() => undefined);
      }
      vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation((async (dir: string) =>
        (dir === repo() && folderProfile ? { name: folderProfile } : {})) as unknown as typeof ConfigLoader.loadLocalConfigProfile);
      vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'default' } as Awaited<ReturnType<typeof ConfigLoader.loadGlobalConfigProfile>>);
      vi.mocked(ConfigLoader.load).mockResolvedValue({
        name: 'work',
        provider: 'ai-run-sso',
        baseUrl: 'https://repo.example.com/api',
        codeMieUrl: 'https://repo.example.com',
        codeMieProject: 'Proj-R',
        model: 'claude-sonnet-4-6',
      } as Awaited<ReturnType<typeof ConfigLoader.load>>);
      let spawnArgs: string[] = [];
      vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
        spawnArgs = args;
        const arg = (name: string): string => args[args.indexOf(name) + 1];
        writeFileSync(arg('--state-file'), JSON.stringify({
          pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', profile: arg('--profile'),
          gatewayKey: arg('--gateway-key'), targetUrl: arg('--target-url'), provider: arg('--provider'), startedAt: 'x',
        }), 'utf-8');
        return process.pid;
      }) as unknown as typeof spawnDetached);
      return () => spawnArgs;
    }

    it('starts on the profile\'s own config loaded from that folder, its project and model included', async () => {
      const spawnArgs = await arrangeRecordedFolder('work');
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
      const { ConfigLoader } = await import('../../../../utils/config.js');

      await ensureOtlpProxy(AGENT);

      expect(ConfigLoader.load).toHaveBeenCalledWith(repo(), { name: 'work' });
      const { reportDaemonProfileIdentity } = await import('../../../../agents/core/launch-identity.js');
      expect(reportDaemonProfileIdentity).toHaveBeenCalledWith(expect.objectContaining({ name: 'work' }), 'hook', repo());
      const args = spawnArgs();
      const arg = (name: string): string => args[args.indexOf(name) + 1];
      expect(arg('--project')).toBe('Proj-R');
      expect(arg('--model')).toBe('claude-sonnet-4-6');
      expect(arg('--profile')).toBe('work');
      expect(arg('--target-url')).toBe('https://repo.example.com/api');
    });

    it('a folder whose config no longer holds the profile: started from the record with no --project', async () => {
      const spawnArgs = await arrangeRecordedFolder(undefined);
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      await ensureOtlpProxy(AGENT);

      const args = spawnArgs();
      expect(args[args.indexOf('--target-url') + 1]).toBe('https://x.example.com/code-assistant-api');
      expect(args).not.toContain('--project');
    });

    it('a folder whose config holds another profile than the recorded one: started from the record with no --project', async () => {
      const spawnArgs = await arrangeRecordedFolder('other');
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      await ensureOtlpProxy(AGENT);

      const args = spawnArgs();
      expect(args[args.indexOf('--target-url') + 1]).toBe('https://x.example.com/code-assistant-api');
      expect(args).not.toContain('--project');
    });
  });

  describe('over a live daemon of the local folder', () => {
    let sleeper: ChildProcess;
    const version = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string }).version;
    /** Every argument list the stand-in spawn was given. */
    let spawned: string[][];
    /** The stand-in's `/health`, answering its pid on its port, so a stop on Windows proves it; the requests it got. */
    let health: Server;
    let healthHits: number;
    let port: number;
    const hostPlatform = process.platform;

    beforeEach(async () => {
      // A live process stands for the local daemon: the backend cold start stops it when it replaces it.
      sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      healthHits = 0;
      health = createServer((_req, res) => {
        healthHits++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', port, pid: sleeper.pid }));
      });
      await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
      port = (health.address() as AddressInfo).port;
      writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify({
        pid: sleeper.pid, port, url: `http://127.0.0.1:${port}`, profile: '', gatewayKey: 'codemie-proxy',
        mode: 'local', version, startedAt: 'x',
      }), 'utf-8');
      spawned = [];
      const { ConfigLoader } = await import('@/utils/config.js');
      const { spawnDetached } = await import('@/utils/processes.js');
      const { logger } = await import('@/utils/logger.js');
      for (const method of ['debug', 'status', 'warn', 'success', 'info'] as const) {
        vi.spyOn(logger, method).mockImplementation(() => undefined);
      }
      vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'work' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
      vi.mocked(ConfigLoader.load).mockResolvedValue({
        name: 'work',
        provider: 'ai-run-sso',
        baseUrl: 'https://x.example.com/api',
        codeMieUrl: 'https://x.example.com',
      } as Awaited<ReturnType<typeof ConfigLoader.load>>);
      vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
        spawned.push(args.slice(1));
        const arg = (name: string): string => args[args.indexOf(name) + 1];
        writeFileSync(arg('--state-file'), JSON.stringify({
          pid: process.pid, port: 4999, url: 'http://127.0.0.1:4999', profile: arg('--profile'),
          gatewayKey: arg('--gateway-key'), targetUrl: arg('--target-url'), provider: arg('--provider'), startedAt: 'x',
        }), 'utf-8');
        return process.pid;
      }) as unknown as typeof spawnDetached);
    });

    afterEach(async () => {
      Object.defineProperty(process, 'platform', { value: hostPlatform });
      sleeper.kill('SIGKILL');
      health.closeAllConnections();
      await new Promise<void>((resolve) => health.close(() => resolve()));
    });

    /** On Windows, a not-proven stop of the stand-in recorded a moment ago. */
    function recentUnprovenStop(): string {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const at = new Date().toISOString();
      writeFileSync(join(home, 'proxy-daemon-unproven.json'), JSON.stringify({
        pid: sleeper.pid, port, startedAt: 'x', at, cause: `no answer on port ${port} within 5 s`,
      }));
      return `the process at pid ${sleeper.pid} could not be confirmed as the proxy daemon (no answer on port ${port} within 5 s, at ${at})`;
    }

    /** The stand-in as a profile's daemon of an older CLI: a hook does not adopt it and starts from its state. */
    function profileDaemonOfOlderCli(): Record<string, unknown> {
      const state = {
        pid: sleeper.pid, port, url: `http://127.0.0.1:${port}`, profile: 'work', gatewayKey: 'codemie-proxy', version: '0.0.1',
        targetUrl: 'https://x.example.com/api', provider: 'ai-run-sso', model: 'claude-sonnet-4-6', startedAt: 'x',
      };
      writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify(state), 'utf-8');
      return state;
    }

    const exited = (): Promise<boolean> =>
      sleeper.exitCode !== null || sleeper.signalCode !== null
        ? Promise.resolve(true)
        : new Promise((resolve) => sleeper.once('exit', () => resolve(true)));

    it('under a local-folder record: not adopted and not replaced, nothing started', async () => {
      writeFileSync(join(home, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      await ensureOtlpProxy(AGENT, 'UserPromptSubmit');

      expect(spawned).toEqual([]);
      expect(JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8'))).toMatchObject({ pid: sleeper.pid, mode: 'local' });
      expect(sleeper.exitCode).toBeNull();
    });

    it('on Windows, a not-proven stop of the stand-in recorded a moment ago: the hook\'s cold start throws from the record, no /health asked, the stand-in kept', async () => {
      writeFileSync(join(home, 'background-destination.json'), JSON.stringify({
        version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
        loginUrl: 'https://x.example.com', savedAt: 1,
      }));
      const replay = recentUnprovenStop();
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      await expect(ensureOtlpProxy(AGENT, 'UserPromptSubmit')).rejects.toThrow(replay);

      expect(healthHits).toBe(0);
      expect(spawned).toEqual([]);
      expect(sleeper.exitCode).toBeNull();
    });

    it('on Windows, the same record over a profile\'s daemon of an older CLI: the hook\'s start from its state throws from the record, no /health asked', async () => {
      profileDaemonOfOlderCli();
      const replay = recentUnprovenStop();
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      // An event that does not adopt an older daemon.
      await expect(ensureOtlpProxy(AGENT, 'Stop')).rejects.toThrow(replay);

      expect(healthHits).toBe(0);
      expect(spawned).toEqual([]);
      expect(sleeper.exitCode).toBeNull();
    });

    it('on Windows, the same record: a command\'s start from the state asks /health, proves the stand-in and replaces it', async () => {
      const state = profileDaemonOfOlderCli();
      recentUnprovenStop();
      const { startFromState } = await import('../otlp-cold-start.js');

      await startFromState(state as unknown as Parameters<typeof startFromState>[0], port);

      expect(healthHits).toBeGreaterThan(0);
      expect(await exited()).toBe(true);
      expect(spawned.map((args) => args[args.indexOf('--target-url') + 1])).toEqual(['https://x.example.com/api']);
    });

    it('under a project record: not adopted, replaced by the profile\'s daemon', async () => {
      writeFileSync(join(home, 'background-destination.json'), JSON.stringify({
        version: 1, project: 'Proj-A', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'dev@example.invalid',
        loginUrl: 'https://x.example.com', savedAt: 1,
      }));
      const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

      await ensureOtlpProxy(AGENT, 'UserPromptSubmit');

      expect(await exited()).toBe(true);
      expect(spawned.map((args) => args[args.indexOf('--target-url') + 1])).toEqual(['https://x.example.com/api']);
      const state = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8'));
      expect(state).toMatchObject({ profile: 'work', targetUrl: 'https://x.example.com/api' });
      expect(state).not.toHaveProperty('mode');
    });
  });
});
