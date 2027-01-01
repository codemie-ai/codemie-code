/**
 * The daemon entry point writes its state file before the Desktop telemetry runtime starts, serves the shared key
 * as the default client of the connection record, and removes only its own state file.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '../../providers/plugins/sso/auth/selection.js';
import type { WatcherCallbacks } from '../../cli/commands/proxy/watcher.js';
import type { AwaitingLoginListener } from '../../cli/commands/proxy/awaiting-login-listener.js';

const runtimeStart = vi.fn();
const runtimeStop = vi.fn();
const writeFileSpy = vi.fn();
const proxyStart = vi.fn();
const proxyStop = vi.fn();
const cliVersion = vi.fn();
/** The config each CodeMieProxy was built with, and each runtime's options. */
const proxyConfigs: Array<Record<string, unknown>> = [];
const runtimeConfigs: Array<Record<string, unknown>> = [];
const resolversBuilt: unknown[][] = [];
/** `config.desktopRepositoryResolver` at each proxy `start()`: the moment the proxy creates its plugins. */
const resolversAtStart: unknown[] = [];
const resolveSSOAuth = vi.fn();
const loginListeners: AwaitingLoginListener[] = [];
let watcherCallbacks: WatcherCallbacks;
let watcherOpts: unknown;

vi.mock('../../providers/plugins/sso/auth/index.js', () => ({ resolveSSOAuth }));
const startSignIn = vi.fn();
const markAuthInvalid = vi.fn();
vi.mock('../../providers/plugins/sso/sso.detached-login.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../providers/plugins/sso/sso.detached-login.js')>()),
  startDetachedSsoLogin: startSignIn,
}));
vi.mock('../../utils/analytics-auth-status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/analytics-auth-status.js')>()),
  markAnalyticsAuthInvalid: markAuthInvalid,
}));
vi.mock('../../cli/commands/proxy/awaiting-login-listener.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/commands/proxy/awaiting-login-listener.js')>();
  return {
    ...actual,
    startAwaitingLoginListener: vi.fn(async (opts) => {
      const listener = await actual.startAwaitingLoginListener(opts);
      loginListeners.push(listener);
      return listener;
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: vi.fn((...args: Parameters<typeof actual.writeFile>) => {
      writeFileSpy(args[0]);
      return actual.writeFile(...args);
    }),
  };
});
vi.mock('../../providers/plugins/sso/index.js', () => ({
  CodeMieProxy: class {
    constructor(private readonly config: Record<string, unknown>) { proxyConfigs.push(config); }
    start = (...args: unknown[]) => {
      resolversAtStart.push(this.config.desktopRepositoryResolver);
      return proxyStart(...args);
    };
    stop = async () => proxyStop();
  },
}));
// The package.json read: the boundary that gives the daemon its version
vi.mock('../../utils/cli-updater.js', () => ({ getCurrentCliVersion: cliVersion }));
vi.mock('../../providers/plugins/sso/proxy/plugins/index.js', () => ({}));
vi.mock('../../telemetry/clients/claude-desktop/ClaudeDesktopTelemetryAdapter.js', () => ({
  ClaudeDesktopTelemetryAdapter: class {},
}));
vi.mock('../../telemetry/runtime/DesktopRepositoryResolver.js', () => ({
  DesktopRepositoryResolver: class {
    constructor(...args: unknown[]) { resolversBuilt.push(args); }
  },
}));
vi.mock('../../telemetry/runtime/DesktopTelemetryRuntime.js', () => ({
  DesktopTelemetryRuntime: class {
    constructor(_adapter: unknown, config: Record<string, unknown>) { runtimeConfigs.push(config); }
    start = runtimeStart;
    triggerPoll = async () => undefined;
    stop = runtimeStop;
  },
}));
vi.mock('../../utils/system-proxy-dispatcher.js', () => ({
  installSystemProxyDispatcher: vi.fn(),
}));
vi.mock('../../cli/commands/proxy/watcher.js', () => ({
  ProxyWatcher: class {
    constructor(opts: unknown, callbacks: WatcherCallbacks) {
      watcherOpts = opts;
      watcherCallbacks = callbacks;
    }
    start = () => undefined;
    stop = () => undefined;
  },
}));

import { DAEMON_CONSENT_PROTOCOL, isDaemonAlive, type DaemonState } from '../../cli/commands/proxy/daemon-manager.js';

/** Waits (real time) until `condition` holds; fails the test after ~5 s. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('condition not met');
}

type RuntimeOptions = { onDesktopConnectedChange: (since: string | undefined) => Promise<void> };

describe('proxy-daemon entry point', () => {
  const originalArgv = process.argv;
  const signalListeners = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };
  let tempDir: string;
  let stateFile: string;
  let codemieHome: string;

  beforeEach(async () => {
    vi.resetModules();
    proxyStart.mockReset().mockResolvedValue({ port: 47999, url: 'http://127.0.0.1:47999' });
    proxyStop.mockReset();
    resolveSSOAuth.mockReset().mockResolvedValue(toSSOAuth({ type: 'cookie', record: { cookies: { test: 'synthetic' }, apiUrl: 'https://codemie.test' } }, 'https://codemie.test'));
    runtimeStart.mockReset();
    runtimeStop.mockReset();
    writeFileSpy.mockReset();
    cliVersion.mockReset().mockResolvedValue('1.2.3');
    proxyConfigs.length = 0;
    runtimeConfigs.length = 0;
    resolversBuilt.length = 0;
    resolversAtStart.length = 0;
    watcherOpts = undefined;
    tempDir = await mkdtemp(join(tmpdir(), 'proxy-daemon-'));
    stateFile = join(tempDir, 'proxy-daemon.json');
    codemieHome = join(tempDir, '.codemie');
    // Before the daemon's import: the connection record's path is fixed when its module loads
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('USERPROFILE', tempDir);
    vi.stubEnv('CODEMIE_HOME', codemieHome);
    process.argv = [
      'node', 'proxy-daemon',
      '--target-url', 'https://upstream.example.com',
      '--state-file', stateFile,
      '--model', 'claude-sonnet-5',
    ];
  });

  afterEach(async () => {
    await Promise.all(loginListeners.splice(0).map(listener => listener.stop()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.argv = originalArgv;
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListeners[signal].includes(listener)) process.off(signal, listener);
      }
    }
    await (await import('../../utils/logger.js')).logger.close();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('writes a live state while the runtime start is still pending', async () => {
    let finishStart!: () => void;
    runtimeStart.mockReturnValue(new Promise<void>(resolve => { finishStart = resolve; }));

    // Not awaited: the module's top-level await holds until the runtime start resolves
    const daemon = import('../proxy-daemon.js');
    await waitFor(() => runtimeStart.mock.calls.length > 0);

    expect(existsSync(stateFile)).toBe(true);
    const state = JSON.parse(await readFile(stateFile, 'utf-8')) as DaemonState;
    expect(state).toMatchObject({
      pid: process.pid,
      port: 47999,
      model: 'claude-sonnet-5',
      version: '1.2.3',
      consentProtocol: DAEMON_CONSENT_PROTOCOL,
      clientType: 'codemie-daemon'
    });
    expect(state).not.toHaveProperty('telemetryMode');
    expect(await isDaemonAlive(state)).toBe(true);

    finishStart();
    await daemon;
  });

  it('builds the resolver and the Desktop runtime with no option, on the daemon\'s port and key', async () => {
    await import('../proxy-daemon.js');

    expect(resolversBuilt).toEqual([[]]);
    expect(runtimeConfigs).toEqual([expect.objectContaining({ clientType: 'claude-desktop', port: 47999, gatewayKey: 'codemie-proxy' })]);
    expect(runtimeStart).toHaveBeenCalled();
  });

  it('gives the proxy the resolver before its first start, and the runtime the same instance', async () => {
    await import('../proxy-daemon.js');

    expect(resolversAtStart).toHaveLength(1);
    expect(resolversAtStart[0]).toBeDefined();
    expect(runtimeConfigs[0].repositoryResolver).toBe(resolversAtStart[0]);
  });

  it('edge: the proxy the watcher restarts starts with the same resolver', async () => {
    await import('../proxy-daemon.js');
    await watcherCallbacks.restart();

    expect(resolversAtStart).toHaveLength(2);
    expect(resolversAtStart[1]).toBeDefined();
    expect(resolversAtStart[1]).toBe(resolversAtStart[0]);
  });

  it('serves the shared key as the client the connection record names', async () => {
    await mkdir(codemieHome, { recursive: true });
    await writeFile(join(codemieHome, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: 'p', clientType: 'codex-desktop' }));

    await import('../proxy-daemon.js');

    expect(proxyConfigs[0]).toMatchObject({ clientType: 'codex-desktop' });
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ clientType: 'codex-desktop' });
  });

  it('serves the shared key as codemie-daemon with no connection record', async () => {
    await import('../proxy-daemon.js');

    expect(proxyConfigs[0]).toMatchObject({ clientType: 'codemie-daemon' });
  });

  it.each([
    ['not JSON', '{not json'],
    ['not an object', '["claude-desktop"]'],
    ['without a profile', JSON.stringify({ version: 1, clientType: 'codex-desktop' })],
  ])('edge: a connection record %s gives codemie-daemon and the daemon starts', async (_case, raw) => {
    await mkdir(codemieHome, { recursive: true });
    await writeFile(join(codemieHome, 'proxy-connection.json'), raw);

    await import('../proxy-daemon.js');

    expect(proxyConfigs[0]).toMatchObject({ clientType: 'codemie-daemon' });
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ pid: process.pid, clientType: 'codemie-daemon' });
  });

  it('edge: the --client-type and --telemetry-mode of an older caller are ignored and the daemon starts', async () => {
    process.argv.push('--client-type', 'x', '--telemetry-mode', 'claude-desktop');

    await import('../proxy-daemon.js');

    const state = JSON.parse(await readFile(stateFile, 'utf-8')) as Record<string, unknown>;
    expect(state).toMatchObject({ pid: process.pid, clientType: 'codemie-daemon' });
    expect(state).not.toHaveProperty('telemetryMode');
  });

  it('a start with --mode local builds a watcher that checks liveness alone', async () => {
    process.argv = ['node', 'proxy-daemon', '--mode', 'local', '--gateway-key', 'codemie-proxy', '--state-file', stateFile];

    await import('../proxy-daemon.js');

    expect(watcherOpts).toMatchObject({ port: 47999, deep: false });
  });

  describe('starts in ingest mode without SSO', () => {
    beforeEach(() => {
      process.argv = ['node', 'proxy-daemon', '--mode', 'ingest', '--gateway-key', 'codemie-proxy', '--state-file', stateFile];
    });

    it('with no --target-url and no stored login it starts and writes mode ingest', async () => {
      resolveSSOAuth.mockResolvedValue(null);
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      await import('../proxy-daemon.js');

      expect(exit).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({
        pid: process.pid, port: 47999, profile: '', gatewayKey: 'codemie-proxy', mode: 'ingest', version: '1.2.3',
      });
      expect(proxyConfigs[0]).toMatchObject({ targetApiUrl: '', ingestIntake: true, gatewayKey: 'codemie-proxy' });
      expect(proxyConfigs[0]).not.toHaveProperty('provider');
      expect(proxyConfigs[0]).not.toHaveProperty('syncApiUrl');
      expect(resolveSSOAuth).not.toHaveBeenCalled();
      expect(watcherOpts).toMatchObject({ port: 47999, deep: false });
    });

    it('keeps the gateway key, OTLP interceptor and no-upstream plugins enabled and every other one off', async () => {
      const { getPluginRegistry } = await import('../../providers/plugins/sso/proxy/plugins/registry.js');
      const { GatewayKeyPlugin } = await import('../../providers/plugins/sso/proxy/plugins/gateway-key.plugin.js');
      const { OtlpPlugin } = await import('../../providers/plugins/sso/proxy/plugins/otlp.plugin.js');
      const { NoUpstreamPlugin } = await import('../../providers/plugins/sso/proxy/plugins/no-upstream.plugin.js');
      const { LocalAnalyticsPlugin } = await import('../../providers/plugins/sso/proxy/plugins/local-analytics.plugin.js');
      const registry = getPluginRegistry();
      const other = { id: 'other', name: 'Other', version: '1.0.0', priority: 50, createInterceptor: () => ({ name: 'other' }) };
      for (const plugin of [new GatewayKeyPlugin(), new OtlpPlugin(), new LocalAnalyticsPlugin(async () => true), other, new NoUpstreamPlugin()]) {
        registry.register(plugin as never);
      }

      await import('../proxy-daemon.js');

      const enabled = Object.fromEntries(registry.getAll().map((plugin) => [plugin.id, registry.getConfig(plugin.id)?.enabled]));
      expect(enabled).toEqual({
        '@codemie/proxy-gateway-key': true, '@codemie/otlp': true, '@codemie/local-analytics': false, other: false, '@codemie/no-upstream': true,
      });
    });

    it('an invalid --mode is still refused', async () => {
      process.argv = ['node', 'proxy-daemon', '--mode', 'bogus', '--state-file', stateFile];
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      await expect(import('../proxy-daemon.js')).rejects.toThrow('exit');
      expect(exit).toHaveBeenCalledWith(1);
    });
  });

  it('edge: an unreadable package version gives version 0.0.0 in the state and to the proxy', async () => {
    cliVersion.mockResolvedValue(null);

    await import('../proxy-daemon.js');

    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ version: '0.0.0' });
    expect(proxyConfigs[0]).toMatchObject({ version: '0.0.0' });
  });

  it('edge: a health tick and a Desktop connection change at the same moment both land in valid JSON', async () => {
    await import('../proxy-daemon.js');
    const { onDesktopConnectedChange } = runtimeConfigs[0] as unknown as RuntimeOptions;

    await Promise.all([watcherCallbacks.onHealthy!(), onDesktopConnectedChange('2026-11-16T10:00:00.000Z')]);
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({
      health: 'ok', desktopConnectedSince: '2026-11-16T10:00:00.000Z',
    });

    await onDesktopConnectedChange(undefined);
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).not.toHaveProperty('desktopConnectedSince');
  });

  describe('cleanup', () => {
    /** Sends SIGTERM and waits for the cleanup to reach its exit. */
    async function terminate(): Promise<void> {
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      process.emit('SIGTERM');
      await waitFor(() => exit.mock.calls.length > 0);
    }

    it('removes a state file that names this process', async () => {
      await import('../proxy-daemon.js');

      await terminate();

      expect(existsSync(stateFile)).toBe(false);
    });

    it('leaves a state file that names another process', async () => {
      await import('../proxy-daemon.js');
      const successor = JSON.stringify({ pid: process.pid + 1, port: 47999 });
      await writeFile(stateFile, successor);

      await terminate();

      expect(await readFile(stateFile, 'utf-8')).toBe(successor);
    });

    it('edge: a Desktop connection change arriving while the cleanup runs creates no state file again', async () => {
      await import('../proxy-daemon.js');
      const { onDesktopConnectedChange } = runtimeConfigs[0] as unknown as RuntimeOptions;
      // The runtime's final poll on stop sees Desktop connected
      runtimeStop.mockImplementation(() => onDesktopConnectedChange('2026-11-16T10:00:00.000Z'));

      await terminate();

      expect(runtimeStop).toHaveBeenCalled();
      expect(existsSync(stateFile)).toBe(false);
    });
  });

  it('writes the state through a temp file named after its own pid', async () => {
    await import('../proxy-daemon.js');

    expect(writeFileSpy).toHaveBeenCalledWith(`${stateFile}.${process.pid}.tmp`);
    expect(existsSync(stateFile)).toBe(true);
  });

  it('starts a browser sign-in only for a request that carries the gateway key while it holds the port', async () => {
    startSignIn.mockReset().mockResolvedValue('started');
    markAuthInvalid.mockReset().mockResolvedValue(undefined);
    const { AuthenticationError } = await import('../../providers/plugins/sso/proxy/proxy-errors.js');
    proxyStart.mockRejectedValueOnce(new AuthenticationError('SSO credentials not found; run codemie profile login'));
    await import('../proxy-daemon.js');
    const state = JSON.parse(await readFile(stateFile, 'utf-8')) as DaemonState;

    expect(watcherCallbacks.isAwaitingLogin?.()).toBe(true);

    const anonymous = await fetch(`${state.url}/v1/messages`, { signal: AbortSignal.timeout(5000) });
    expect(await anonymous.json()).toMatchObject({ error: { message: 'Invalid API key' } });
    expect(startSignIn).not.toHaveBeenCalled();

    const signedRequest = await fetch(`${state.url}/v1/messages`, {
      headers: { Authorization: `Bearer ${state.gatewayKey}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(signedRequest.status).toBe(401);
    expect(await signedRequest.json()).toMatchObject({
      error: { message: expect.stringContaining('A browser sign-in window has been opened automatically') },
    });
    expect(startSignIn).toHaveBeenCalledWith('https://upstream.example.com', 'user');
    expect(markAuthInvalid).toHaveBeenCalledTimes(1);

    // Model discovery is background traffic: it asks for the sign-in subject to the backoff.
    startSignIn.mockClear();
    await fetch(`${state.url}/v1/llm_models`, {
      headers: { Authorization: `Bearer ${state.gatewayKey}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(startSignIn).toHaveBeenCalledWith('https://upstream.example.com', 'background');

    // Once the real proxy is back the watcher goes back to deep checks.
    proxyStart.mockResolvedValueOnce({ port: state.port, url: state.url });
    await watcherCallbacks.onUnauthorized!();
    expect(watcherCallbacks.isAwaitingLogin?.()).toBe(false);
  });

  it('restores the held 401 listener after a failed replacement and retries after sign-in', async () => {
    const { AuthenticationError } = await import('../../providers/plugins/sso/proxy/proxy-errors.js');
    proxyStart.mockRejectedValueOnce(new AuthenticationError('SSO credentials not found; run codemie profile login'));
    await import('../proxy-daemon.js');
    const before = JSON.parse(await readFile(stateFile, 'utf-8')) as DaemonState;

    proxyStart.mockRejectedValueOnce(new Error('transient startup failure'));
    await expect(watcherCallbacks.onUnauthorized!()).rejects.toThrow('transient startup failure');
    const response = await fetch(`${before.url}/v1/messages`, {
      headers: { Authorization: `Bearer ${before.gatewayKey}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining('Automatic recovery will retry') } });
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ port: before.port, pid: before.pid, health: 'unhealthy' });

    proxyStart.mockResolvedValueOnce({ port: before.port, url: before.url });
    await watcherCallbacks.onUnauthorized!();
    expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ port: before.port, pid: before.pid, health: 'ok' });
  });

  it('a restart marks the state in progress before the proxy stops; a restart that succeeds leaves no reason', async () => {
    await import('../proxy-daemon.js');
    const atStop: unknown[] = [];
    proxyStop.mockImplementation(async () => { atStop.push(JSON.parse(await readFile(stateFile, 'utf-8'))); });

    await watcherCallbacks.restart();

    expect(atStop[0]).toMatchObject({ pid: process.pid, health: 'unhealthy', healthReason: 'the in-process restart is in progress' });
    const after = JSON.parse(await readFile(stateFile, 'utf-8')) as DaemonState;
    expect(after).toMatchObject({ pid: process.pid, health: 'ok' });
    expect(after).not.toHaveProperty('healthReason');
  });

  describe('an in-process restart that ends with no listener', () => {
    const reason = 'the in-process restart failed: listen EADDRINUSE: address already in use 127.0.0.1:47999';

    it('a restart whose start rejects with no sign-in listener held: the state marked unhealthy with the reason', async () => {
      await import('../proxy-daemon.js');
      proxyStart.mockRejectedValueOnce(new Error('listen EADDRINUSE: address already in use 127.0.0.1:47999'));

      await expect(watcherCallbacks.restart()).rejects.toThrow('listen EADDRINUSE');

      expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({ pid: process.pid, health: 'unhealthy', healthReason: reason });
    });

    it('the sign-in listener\'s own restart rejecting: the mark names both failures', async () => {
      const { AuthenticationError } = await import('../../providers/plugins/sso/proxy/proxy-errors.js');
      const { startAwaitingLoginListener } = await import('../../cli/commands/proxy/awaiting-login-listener.js');
      proxyStart.mockRejectedValueOnce(new AuthenticationError('SSO credentials not found; run codemie profile login'));
      await import('../proxy-daemon.js');
      proxyStart.mockRejectedValueOnce(new Error('listen EADDRINUSE: address already in use 127.0.0.1:47999'));
      vi.mocked(startAwaitingLoginListener).mockRejectedValueOnce(new Error('the port is taken'));

      await expect(watcherCallbacks.onUnauthorized!()).rejects.toThrow('the port is taken');

      expect(JSON.parse(await readFile(stateFile, 'utf-8'))).toMatchObject({
        pid: process.pid,
        health: 'unhealthy',
        healthReason:
          'the in-process restart failed: listen EADDRINUSE: address already in use 127.0.0.1:47999; the sign-in listener failed: the port is taken',
      });
    });

    it('a state file that names another process: not written', async () => {
      await import('../proxy-daemon.js');
      const successor = JSON.stringify({ pid: process.pid + 1, port: 47999 });
      await writeFile(stateFile, successor);
      proxyStart.mockRejectedValueOnce(new Error('listen EADDRINUSE: address already in use 127.0.0.1:47999'));

      await expect(watcherCallbacks.restart()).rejects.toThrow('listen EADDRINUSE');

      expect(await readFile(stateFile, 'utf-8')).toBe(successor);
    });

    it('a mark that cannot be written: the start\'s own error is rethrown', async () => {
      await import('../proxy-daemon.js');
      proxyStart.mockRejectedValueOnce(new Error('listen EADDRINUSE: address already in use 127.0.0.1:47999'));
      // Both marks fail: the in-progress one before the stop and the failed one after the start.
      writeFileSpy.mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      });

      await expect(watcherCallbacks.restart()).rejects.toThrow('listen EADDRINUSE');

      expect(JSON.parse(await readFile(stateFile, 'utf-8'))).not.toHaveProperty('healthReason');
    });
  });

  it('does not register SSO sign-in recovery for a JWT daemon', async () => {
    process.argv.push('--auth-method', 'jwt');
    await import('../proxy-daemon.js');
    expect(watcherCallbacks.onUnauthorized).toBeUndefined();
  });
});
