/**
 * The rule of the three resolvers, on a home of its own: the sync settings decide `resolveCollection`; the settings
 * installed, the global CLI config and a live daemon with an upstream decide `resolveInstallCollection` and
 * `resolveUninstallCollection`, which takes the local collection past the border only on a trace of the local mode.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncSettings } from '../../../analytics/sync/types.js';
import { isPidAlive, setUpHome, stateFile, tearDownHome, writeLiveState } from './stand.js';

vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  // The start-time comparison runs `ps`: a live pid is the daemon.
  isOwnerAlive: vi.fn(async ({ pid }: { pid: number }) => isPidAlive(pid)),
}));

const LOCAL_SETTINGS: SyncSettings = {
  webhookUrl: 'https://example.invalid/hook?sig=FAKE',
  format: 'json',
  includeExternal: 'never',
  at: '03:00',
  local: true,
  localJob: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' },
};

let home: string;
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
});
afterEach(async () => {
  await tearDownHome(home);
  vi.doUnmock('../../../proxy/client-targets.js');
});

const settingsPath = (): string => join(home, 'analytics-sync.json');
const writeSettings = (settings: unknown): void =>
  writeFileSync(settingsPath(), typeof settings === 'string' ? settings : JSON.stringify(settings));
const writeConfig = (config: unknown): void =>
  writeFileSync(join(home, 'codemie-cli.config.json'), typeof config === 'string' ? config : JSON.stringify(config));

/** The mode of a collection: only the local one refuses `proxy disconnect`. */
function kindOf(collection: { guardProxyCommand(command: 'disconnect'): void }): 'local' | 'backend' {
  try {
    collection.guardProxyCommand('disconnect');
    return 'backend';
  } catch {
    return 'local';
  }
}

describe('resolveCollection', () => {
  it.each([
    ['no settings file', undefined, 'backend'],
    ['settings with no local', { ...LOCAL_SETTINGS, local: undefined, localJob: undefined }, 'backend'],
    ['settings with local: true', LOCAL_SETTINGS, 'local'],
    ['settings that are not JSON', '{not json', 'backend'],
    ['settings with local: "yes"', { ...LOCAL_SETTINGS, local: 'yes' }, 'backend'],
  ] as const)('$0 → $2', async (_name, settings, expected) => {
    if (settings !== undefined) writeSettings(settings);
    const { resolveCollection } = await import('../resolve.js');

    expect(kindOf(await resolveCollection())).toBe(expected);
  });

  it('a hook after the settings are removed gets the backend collection', async () => {
    writeSettings(LOCAL_SETTINGS);
    const { resolveCollection } = await import('../resolve.js');
    expect(kindOf(await resolveCollection())).toBe('local');

    unlinkSync(settingsPath());

    expect(kindOf(await resolveCollection())).toBe('backend');
  });
});

describe('resolveGuardCollection', () => {
  const refusal = (): string =>
    `The sync settings at ${settingsPath()} cannot be read, and this machine runs the local analytics mode of ` +
    '`codemie analytics sync`. Mend or remove the file and run `codemie analytics sync install` again.';

  it.each([
    ['a daemon state that says local', () => writeFileSync(stateFile(home), JSON.stringify({ pid: 999999, port: 4001, mode: 'local' }))],
    ['the local spool folder', () => mkdirSync(join(home, 'analytics', 'spool'), { recursive: true })],
    ['the exclusion-marks folder', () => mkdirSync(join(home, 'analytics', 'excluded'), { recursive: true })],
  ] as const)('settings that are not JSON with %s → refuses every command, naming the file', async (_trace, leave) => {
    writeSettings('{not json');
    leave();
    const { resolveGuardCollection } = await import('../resolve.js');
    const { ConfigurationError } = await import('@/utils/errors.js');
    const collection = await resolveGuardCollection();

    expect(() => collection.guardProxyCommand('disconnect')).toThrow(new ConfigurationError(refusal()));
    await expect(collection.beforeConnect({ targets: ['vscode'], yes: true })).rejects.toThrow(new ConfigurationError(refusal()));
    await expect(collection.daemon.start({})).rejects.toThrow(new ConfigurationError(refusal()));
    await expect(collection.daemon.start({ profile: 'work' })).rejects.toThrow(new ConfigurationError(refusal()));
    await expect(collection.daemon.restart({})).rejects.toThrow(new ConfigurationError(refusal()));
  });

  it.each([
    ['settings that are not JSON with no trace', '{not json', false],
    ['no settings file with the local spool folder', undefined, true],
  ] as const)('%s → refuses nothing', async (_name, settings, trace) => {
    if (settings !== undefined) writeSettings(settings);
    if (trace) mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });
    const { resolveGuardCollection } = await import('../resolve.js');
    const collection = await resolveGuardCollection();

    expect(() => collection.guardProxyCommand('disconnect')).not.toThrow();
    await expect(collection.beforeConnect({ targets: ['vscode'], yes: true })).resolves.not.toBeNull();
    expect(collection.daemon).toEqual((await import('../backend.js')).backendCollection().daemon);
  });
});

describe('resolveInstallCollection', () => {
  async function resolved(previous: SyncSettings | null): Promise<{ kind: string; note?: string }> {
    const { resolveInstallCollection } = await import('../resolve.js');
    const { collection, note } = await resolveInstallCollection(previous);
    return { kind: kindOf(collection), ...(note !== undefined && { note }) };
  }

  it('no CLI config → local', async () => {
    expect(await resolved(null)).toEqual({ kind: 'local' });
  });

  it('a config with no profile and an email → local', async () => {
    const { ConfigLoader } = await import('@/utils/config.js');
    await ConfigLoader.saveUserEmail('dev@example.com');

    expect(await resolved(null)).toEqual({ kind: 'local' });
  });

  const PROFILE_LINE =
    'Local analytics mode turned on: sessions are now gathered into the local folder; earlier versions installed the ' +
    'report job only on a machine with a CodeMie CLI profile. To go back, run `codemie analytics sync uninstall`.';

  /** The client targets `readClientTargetStates` answers: [label, connected, error?]. */
  function stubClients(...states: Array<[string, boolean, string?]>): void {
    vi.doMock('../../../proxy/client-targets.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/client-targets.js')>()),
      readClientTargetStates: vi.fn(async () =>
        states.map(([label, connected, error]) => ({ target: { label }, connected, ...(error !== undefined && { error }) })) as never
      ),
    }));
  }

  it('a legacy single-provider config and no connected client → local, with the profile line', async () => {
    writeConfig({ provider: 'openai', baseUrl: 'https://api.example.invalid', model: 'gpt' });
    stubClients(['Claude Code', false]);
    const { resolveInstallCollection } = await import('../resolve.js');

    const result = await resolveInstallCollection(null);

    expect(result.profileLine).toBe(PROFILE_LINE);
    expect(result.note).toBeUndefined();
    expect(await resolved(null)).toEqual({ kind: 'local' });
  });

  it('one profile and no connected client → local, with the profile line', async () => {
    writeConfig({ version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } });
    stubClients(['Claude Code', false]);
    const { resolveInstallCollection } = await import('../resolve.js');

    expect((await resolveInstallCollection(null)).profileLine).toBe(PROFILE_LINE);
  });

  it('a profile on a machine installed local → no profile line', async () => {
    writeConfig({ version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } });
    const { resolveInstallCollection } = await import('../resolve.js');

    expect((await resolveInstallCollection(LOCAL_SETTINGS)).profileLine).toBeUndefined();
  });

  it('a connected client, with or without a profile → backend, the note names the clients', async () => {
    writeConfig({ version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } });
    stubClients(['Claude Code', true], ['Codex', false], ['Gemini CLI', false, 'boom']);

    expect(await resolved(null)).toEqual({
      kind: 'backend',
      note:
        'Local analytics mode not turned on: this machine is connected to a CodeMie project (Claude Code, Gemini CLI). ' +
        'To turn it on, run `codemie proxy disconnect`, then this command again.',
    });
    const { resolveInstallCollection } = await import('../resolve.js');
    expect((await resolveInstallCollection(null)).profileLine).toBeUndefined();
  });

  it('a config file that does not parse → throws, naming the file alone and nothing of its text', async () => {
    writeConfig('{"apiKey": "sk-SECRET1",');
    const { resolveInstallCollection } = await import('../resolve.js');
    const { SyncConfigError } = await import('@/utils/errors.js');

    const error = await resolveInstallCollection(null).then(() => undefined, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(SyncConfigError);
    expect((error as Error).message).toBe(`The CodeMie CLI config at ${join(home, 'codemie-cli.config.json')} is not valid JSON.`);
    expect((error as Error).message).not.toContain('SECRET1');
  });

  /** The `SyncConfigError` `resolveInstallCollection` rejects with for `previous`. */
  async function refusal(previous: SyncSettings | null): Promise<Error> {
    const { resolveInstallCollection } = await import('../resolve.js');
    const { SyncConfigError } = await import('@/utils/errors.js');
    const error = await resolveInstallCollection(previous).then(() => undefined, (rejected: unknown) => rejected);
    expect(error).toBeInstanceOf(SyncConfigError);
    return error as Error;
  }

  it('settings installed local never read the connectors and never throw over them', async () => {
    const readClientTargetStates = vi.fn(async () => {
      throw new Error('connectors read');
    });
    vi.doMock('../../../proxy/client-targets.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/client-targets.js')>()), readClientTargetStates }));

    expect(await resolved(LOCAL_SETTINGS)).toEqual({ kind: 'local' });
    expect(readClientTargetStates).not.toHaveBeenCalled();
  });

  it('settings installed local, no profile and a live local daemon → local', async () => {
    await writeLiveState(home, { mode: 'local' });

    expect(await resolved(LOCAL_SETTINGS)).toEqual({ kind: 'local' });
  });

  it('settings installed local and a CLI config that does not parse → rejects, naming the file', async () => {
    writeConfig('{ not json');

    expect((await refusal(LOCAL_SETTINGS)).message).toBe(
      `The CodeMie CLI config at ${join(home, 'codemie-cli.config.json')} is not valid JSON.`
    );
  });

  it('a connection record, a dead daemon\'s state with an upstream and an active connector, with no profile → backend, the connector is a connection', async () => {
    writeFileSync(join(home, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: 'work', updatedAt: '' }));
    writeFileSync(stateFile(home), JSON.stringify({
      pid: 999_999_999, port: 4001, url: 'http://127.0.0.1:4001', profile: 'work', gatewayKey: 'k',
      targetUrl: 'https://codemie.example.invalid', provider: 'ai-run-sso', startedAt: new Date().toISOString(),
    }));
    const { writeCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotConnectorScope('copilot-cli-otlp', { enabled: true, scope: 'user' });

    expect((await resolved(null)).kind).toBe('backend');
  });

  it("settings removed or unreadable (previous = null) with the local install's own hooks and the local spool in place → local, no note", async () => {
    const { writeCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotConnectorScope('copilot-cli-otlp', { enabled: true, scope: 'user' });
    mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });

    expect(await resolved(null)).toEqual({ kind: 'local' });
  });

  it('a live daemon with an upstream and no connected client → local', async () => {
    await writeLiveState(home, { port: 4321, targetUrl: 'https://codemie.example.invalid', provider: 'ai-run-sso', profile: 'p' });
    stubClients(['Claude Code', false]);

    expect(await resolved(null)).toEqual({ kind: 'local' });
  });

  it('no profile and a live local daemon → local', async () => {
    await writeLiveState(home, { mode: 'local' });

    expect(await resolved(null)).toEqual({ kind: 'local' });
  });
});

describe('resolveUninstallCollection', () => {
  const BACKEND_SETTINGS = { ...LOCAL_SETTINGS, local: undefined, localJob: undefined };
  const PROFILE = { version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } };
  const LEGACY = { provider: 'openai', baseUrl: 'https://api.example.invalid', model: 'gpt' };
  const UPSTREAM = { port: 4321, targetUrl: 'https://codemie.example.invalid', provider: 'ai-run-sso', profile: 'p' };

  type Trace = 'dead local state' | 'spool' | 'marks' | 'sessions';
  /** Stages a trace of the local mode, or the analytics folder (`sessions`), which is none. */
  function stageTrace(trace: Trace): void {
    if (trace === 'dead local state') {
      writeFileSync(stateFile(home), JSON.stringify({
        pid: 999_999_999, port: 4001, url: 'http://127.0.0.1:4001', profile: '', gatewayKey: 'k', mode: 'local',
        startedAt: new Date().toISOString(),
      }));
      return;
    }
    const dir = join(home, 'analytics', { spool: 'spool', marks: 'excluded', sessions: 'sessions' }[trace]);
    mkdirSync(dir, { recursive: true });
    if (trace === 'sessions') writeFileSync(join(dir, 's1.jsonl'), '{}\n');
  }

  it.each([
    ['no settings, no trace', undefined, undefined, undefined, undefined, 'backend'],
    ['settings {}, no trace', {}, undefined, undefined, undefined, 'backend'],
    ["a backend install's settings, no trace", BACKEND_SETTINGS, undefined, undefined, undefined, 'backend'],
    ['settings {} and a dead daemon\'s local state', {}, undefined, undefined, 'dead local state', 'local'],
    ['settings {} and the local spool', {}, undefined, undefined, 'spool', 'local'],
    ['settings {} and the exclusion marks', {}, undefined, undefined, 'marks', 'local'],
    ['no settings and the local spool', undefined, undefined, undefined, 'spool', 'local'],
    ['settings {} and a live local daemon', {}, undefined, { mode: 'local' }, undefined, 'local'],
    ['settings {}, the local spool and a profile', {}, PROFILE, undefined, 'spool', 'local'],
    ["settings {}, the local spool and a legacy single-provider config", {}, LEGACY, undefined, 'spool', 'local'],
    ['settings {}, the local spool and a live daemon with an upstream', {}, undefined, UPSTREAM, 'spool', 'local'],
    ['settings {}, the local spool and a config that is not JSON', {}, '{ not json', undefined, 'spool', 'backend'],
    ['settings with local: true and a profile, no trace', LOCAL_SETTINGS, PROFILE, undefined, undefined, 'local'],
    ['settings that are not JSON', '{not json', undefined, undefined, undefined, 'backend'],
    ['settings {} and the analytics folder alone', {}, undefined, undefined, 'sessions', 'backend'],
  ] as const)('$0 → $5', async (_name, settings, config, daemon, trace, expected) => {
    if (settings !== undefined) writeSettings(settings);
    if (config !== undefined) writeConfig(config);
    if (daemon !== undefined) await writeLiveState(home, daemon);
    if (trace !== undefined) stageTrace(trace);
    const { resolveUninstallCollection } = await import('../resolve.js');

    const collection = await resolveUninstallCollection();

    expect(kindOf(collection)).toBe(expected);
  });

  it("settings {} with the local install's own hooks and the local spool, the real client targets → local: the teardown runs", async () => {
    writeSettings({});
    stageTrace('spool');
    const { writeCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotConnectorScope('copilot-cli-otlp', { enabled: true, scope: 'user' });
    const { resolveUninstallCollection } = await import('../resolve.js');

    expect(kindOf(await resolveUninstallCollection())).toBe('local');
  });

  it.each([
    ['a connected client config and the local spool', 'backend', true, false],
    ['a connected hook-based connector and the local spool', 'local', true, true],
    ['no connected client and the local spool', 'local', false, false],
  ] as const)('settings {} and %s → %s', async (_name, expected, connected, hooks) => {
    writeSettings({});
    stageTrace('spool');
    vi.doMock('../../../proxy/client-targets.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/client-targets.js')>()),
      readClientTargetStates: vi.fn(async () => [
        { target: { label: 'Codex desktop', ...(hooks && { readHookInstall: async () => null }) }, connected },
      ]),
    }));
    const { resolveUninstallCollection } = await import('../resolve.js');

    const collection = await resolveUninstallCollection();

    expect(kindOf(collection)).toBe(expected);
  });
});

describe('collection destination', () => {
  const launchEnv = {
    CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:4555',
    CODEMIE_SESSION_ANALYTICS_KEY: 'FAKE-INTAKE-KEY',
    CODEMIE_PROJECT: 'launch-project',
    CODEMIE_SYNC_API_URL: 'https://env.example/code-assistant-api',
    CODEMIE_SESSION_ANALYTICS_OWNER: 'dev@example.invalid',
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the launch destination when the session-proxy env is set, without reading daemon state', async () => {
    for (const [name, value] of Object.entries(launchEnv)) vi.stubEnv(name, value);
    const readState = vi.fn(async () => {
      throw new Error('daemon state read');
    });
    vi.doMock('../../../proxy/daemon-manager.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/daemon-manager.js')>()),
      readState,
    }));
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();

    expect(await collection.destination()).toEqual({
      project: 'launch-project',
      environmentUrl: 'https://env.example/code-assistant-api',
      owner: 'dev@example.invalid',
      source: 'session-proxy',
    });
    expect(collection.hookPolicy().alwaysTracked?.()).toBe(true);
    expect(readState).not.toHaveBeenCalled();
  });

  it('a JWT launch (the off marker) gets the do-not-send destination without the always-tracked policy (CR-006)', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OFF', 'jwt');
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();

    expect((await collection.destination())?.source).toBe('none');
    expect(collection.hookPolicy().alwaysTracked?.() ?? false).toBe(false);
  });

  it('builds the same shape from coldStartTarget on the background path (a connection record, none stored)', async () => {
    vi.doMock('../stored-destination.js', () => ({ readStoredDestination: vi.fn(async () => ({ kind: 'none' })) }));
    vi.doMock('../../../proxy/daemon-manager.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/daemon-manager.js')>()),
      readConnectionRecord: vi.fn(async () => ({ version: 1, profile: 'work', updatedAt: 'x' })),
    }));
    vi.doMock('../../../proxy/cold-start-target.js', () => ({
      coldStartTarget: vi.fn(async () => ({ kind: 'state', profile: 'work', state: {} })),
    }));
    vi.doMock('@/utils/config.js', async (importOriginal) => {
      const original = await importOriginal<typeof import('@/utils/config.js')>();
      original.ConfigLoader.analyticsProjectOf = vi.fn(async () => 'profile-project');
      return original;
    });
    vi.doMock('@/agents/core/hook-credentials.js', () => ({
      resolveHookCredentials: vi.fn(async () => ({
        cookies: {},
        apiUrl: 'https://env.example/code-assistant-api',
        email: 'dev@example.invalid',
      })),
    }));
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();
    const destination = await collection.destination();

    expect(destination).toEqual({
      project: 'profile-project',
      environmentUrl: 'https://env.example/code-assistant-api',
      owner: 'dev@example.invalid',
      source: 'background',
    });
    expect(collection.hookPolicy().alwaysTracked?.() ?? false).toBe(false);
  });
});
