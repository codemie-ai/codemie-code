/**
 * The local collection's own parts on a home of its own, with stand-in daemon processes: the hooks' policy, the
 * exported file, the guard of the proxy commands, `proxy start` / `restart`, the status line and the teardown.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { SyncSettings } from '../../../analytics/sync/types.js';
import { defaultSchedulerName, type JobCommand, type Scheduler } from '../../../analytics/sync/scheduler/index.js';
import { isPidAlive, setUpHome, spawnedArgs, stateFile, tearDownHome, writeLiveState } from './stand.js';

vi.mock('@/utils/processes.js', async (importOriginal) => {
  const { isPidAlive: alive, standInSpawn: spawnStandIn } = await import('./stand.js');
  return {
    ...(await importOriginal<typeof import('@/utils/processes.js')>()),
    spawnDetached: vi.fn(spawnStandIn),
    // The start-time comparison runs `ps`: a live pid is the daemon.
    isOwnerAlive: vi.fn(async ({ pid }: { pid: number }) => alive(pid)),
    // No `codemie` on PATH: the hook commands name this build.
    getCommandPath: vi.fn(async () => null),
  };
});
/** A path whose removal fails, as a folder another process holds open would. */
const rmFailure = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (args[0] === rmFailure.path) throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${String(args[0])}'`), { code: 'EBUSY' });
      return actual.rm(...args);
    },
  };
});
/** The connect question: the answer of the Confirm / Decline list, and whether the terminal is interactive. */
const asked = vi.hoisted(() => ({ prompt: vi.fn(), nonInteractive: false }));
vi.mock('inquirer', () => ({ default: { prompt: asked.prompt } }));
vi.mock('@/utils/interactive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/interactive.js')>()),
  isNonInteractiveEnvironment: () => asked.nonInteractive,
}));
vi.mock('@/utils/cli-updater.js', async (importOriginal) => {
  const { OWN_VERSION } = await import('./stand.js');
  return {
    ...(await importOriginal<typeof import('@/utils/cli-updater.js')>()),
    getCurrentCliVersion: vi.fn(async () => OWN_VERSION),
  };
});

const SETTINGS: SyncSettings = {
  webhookUrl: 'https://example.invalid/hook?sig=FAKE',
  format: 'json',
  includeExternal: 'never',
  at: '03:00',
  local: true,
  localJob: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' },
};
const REFUSAL =
  'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first.';

let home: string;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
  vi.clearAllMocks();
  rmFailure.path = undefined;
  asked.prompt.mockReset();
  asked.nonInteractive = false;
  writeFileSync(join(home, 'analytics-sync.json'), JSON.stringify(SETTINGS));
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  log.mockRestore();
  await tearDownHome(home);
});

async function collection(settings: SyncSettings = SETTINGS) {
  return (await import('../local.js')).localCollection(settings);
}

const SYNC_ARGS = ['analytics', 'sync', 'run', '--scheduled'];
/** A machine with no sync email: the identity rejects as `resolveSyncIdentity` does. */
const noIdentity = async (): Promise<string> => {
  const { SyncIdentityMissingError } = await import('@/utils/errors.js');
  throw new SyncIdentityMissingError();
};

/** A scheduler of one job: nothing registered, nothing removed, unless `overrides` says so. */
function scheduler(overrides: Partial<Scheduler> = {}): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => false,
    query: async () => 'disabled',
    exists: async () => 'absent',
    command: async () => null,
    ...overrides,
  };
}

describe('localCollection — the status session lines', () => {
  it('prints the local sessions after the mode line', async () => {
    mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'spool', 'sp1.hooks.ndjson'), '{}\n');
    mkdirSync(join(home, 'analytics', 'sessions'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'sessions', 'done.hooks.jsonl'), '{}\n');
    const job = scheduler({ command: async () => null });

    const lines = await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity });

    expect(lines[0]).toMatch(/^Mode: /);
    expect(lines.slice(1)).toEqual([
      '  sp1 · local folder, not moved yet',
      expect.stringMatching(/^ {2}done · local folder, moved \d{4}-\d\d-\d\dT/),
    ]);
  });
});

describe('localCollection', () => {
  it('exports the analytics folder beside the report', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    expect((await collection()).exportSource()).toBeInstanceOf(FolderReportSource);
  });

  it('collects under LocalPolicy built from the --include-external answer of this platform', async () => {
    const { LocalPolicy } = await import('../local-policy.js');
    const gate = async (): Promise<'continue' | 'stop'> => 'continue';
    const always = (await collection({ ...SETTINGS, includeExternal: 'always' })).hookPolicy();
    const never = (await collection({ ...SETTINGS, includeExternal: 'never' })).hookPolicy();

    expect(always).toBeInstanceOf(LocalPolicy);
    expect(await always.admit('s-1', gate)).toBe('continue');
    expect(await never.admit('s-1', gate)).toBe('stop');
  });

  it('prints the mode as the status line of sync status, naming the analytics folder under CODEMIE_HOME', async () => {
    expect(await (await collection()).statusLines({ job: scheduler({ command: async () => null }), settings: SETTINGS, resolveIdentity: noIdentity })).toEqual([
      `Mode: local — delivers the OTLP files of ${join(home, 'analytics', 'sessions')} beside the JSON report`,
    ]);
  });

  it('prints a line per missing Node or CLI of the registered job after the mode', async () => {
    const entry = join(home, 'codemie.js');
    writeFileSync(entry, '');
    const gone = join(home, 'gone', 'node');
    const job = scheduler({ command: async () => ({ node: gone, entry, args: SYNC_ARGS, env: {} }) });

    expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity })).toEqual([
      `Mode: local — delivers the OTLP files of ${join(home, 'analytics', 'sessions')} beside the JSON report`,
      `  The scheduled job points at a missing Node or CLI (${gone}) — Run \`codemie analytics sync install\` again.`,
    ]);
  });

  it('prints the mode alone when the registered job\'s Node and CLI are there', async () => {
    const entry = join(home, 'codemie.js');
    writeFileSync(entry, '');
    const job = scheduler({ command: async () => ({ node: process.execPath, entry, args: SYNC_ARGS, env: {} }) });

    expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity })).toHaveLength(1);
  });

  it('prints the mode alone when the job cannot be read', async () => {
    const job = scheduler({ command: async () => { throw new Error('EACCES'); } });

    expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity })).toEqual([
      `Mode: local — delivers the OTLP files of ${join(home, 'analytics', 'sessions')} beside the JSON report`,
    ]);
  });

  describe('the sync email', () => {
    const MODE = () => `Mode: local — delivers the OTLP files of ${join(home, 'analytics', 'sessions')} beside the JSON report`;
    const identity = async () => 'Jane.Doe@x.com';

    it('the email line after the mode, before the path lines', async () => {
      const entry = join(home, 'codemie.js');
      writeFileSync(entry, '');
      const gone = join(home, 'gone', 'node');
      const job = scheduler({ command: async () => ({ node: gone, entry, args: SYNC_ARGS, env: {} }) });

      expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: identity })).toEqual([
        MODE(),
        '  Sync email:            Jane.Doe@x.com',
        `  The scheduled job points at a missing Node or CLI (${gone}) — Run \`codemie analytics sync install\` again.`,
      ]);
    });

    it('no identity → no email line', async () => {
      const job = scheduler({ command: async () => null });

      expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity })).toEqual([MODE()]);
    });

    it('a job whose read rejects → the mode and the email still printed', async () => {
      const job = scheduler({ command: async () => { throw new Error('EACCES'); } });

      expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: identity })).toEqual([
        MODE(),
        '  Sync email:            Jane.Doe@x.com',
      ]);
    });

    it('no identity and a job with a gone Node → the mode and the path line', async () => {
      const entry = join(home, 'codemie.js');
      writeFileSync(entry, '');
      const gone = join(home, 'gone', 'node');
      const job = scheduler({ command: async () => ({ node: gone, entry, args: SYNC_ARGS, env: {} }) });

      expect(await (await collection()).statusLines({ job, settings: SETTINGS, resolveIdentity: noIdentity })).toEqual([
        MODE(),
        `  The scheduled job points at a missing Node or CLI (${gone}) — Run \`codemie analytics sync install\` again.`,
      ]);
    });
  });

  describe('a registered job that cannot be read: the saved paths', () => {
    const MODE = () => `Mode: local — delivers the OTLP files of ${join(home, 'analytics', 'sessions')} beside the JSON report`;
    function savedJob(): { gone: string; settings: SyncSettings } {
      const entry = join(home, 'codemie.js');
      writeFileSync(entry, '');
      const gone = join(home, 'gone', 'node');
      return { gone, settings: { ...SETTINGS, localJob: { node: gone, entry } } };
    }

    it('present, its localJob Node gone: the line of that path', async () => {
      const { gone, settings } = savedJob();
      const job = scheduler({ exists: async () => 'present', command: async () => null });

      expect(await (await collection()).statusLines({ job, settings, resolveIdentity: noIdentity })).toEqual([
        MODE(),
        `  The scheduled job points at a missing Node or CLI (${gone}) — Run \`codemie analytics sync install\` again.`,
      ]);
    });

    it.each(['absent', 'unknown'] as const)('%s: no path line', async (presence) => {
      const { settings } = savedJob();
      const job = scheduler({ exists: async () => presence, command: async () => null });

      expect(await (await collection()).statusLines({ job, settings, resolveIdentity: noIdentity })).toEqual([MODE()]);
    });

    it('a present job that reads back with existing paths while localJob\'s are gone: no line', async () => {
      const { settings } = savedJob();
      const job = scheduler({
        exists: async () => 'present',
        command: async () => ({ node: process.execPath, entry: join(home, 'codemie.js'), args: SYNC_ARGS, env: {} }),
      });

      expect(await (await collection()).statusLines({ job, settings, resolveIdentity: noIdentity })).toEqual([MODE()]);
    });

    it('settings with no localJob and a present job that cannot be read: no line', async () => {
      const settings: SyncSettings = { ...SETTINGS, localJob: undefined };
      const job = scheduler({ exists: async () => 'present', command: async () => null });

      expect(await (await collection()).statusLines({ job, settings, resolveIdentity: noIdentity })).toEqual([MODE()]);
    });
  });

  it('its doctor plan names the local next steps, no status lines, no keyed probe and the mode as the daemon label', async () => {
    const { doctor } = await collection();
    const state = { pid: 1, port: 4001, url: 'http://127.0.0.1:4001', profile: '', gatewayKey: 'codemie-proxy', mode: 'local' as const, startedAt: '2026-11-22T00:00:00.000Z' };
    const steps = ['codemie proxy start', 'codemie analytics sync status', 'codemie proxy doctor'];

    expect(doctor.nextSteps('stop')).toEqual(steps);
    expect(doctor.nextSteps('status')).toEqual(steps);
    expect(doctor.statusLines(state)).toEqual([]);
    expect(doctor.authProbe(true)).toBe(false);
    expect(doctor.daemonLabel(state)).toBe('local analytics mode');
  });

  it('refuses disconnect, naming sync uninstall', async () => {
    const { ConfigurationError } = await import('@/utils/errors.js');
    const local = await collection();

    expect(() => local.guardProxyCommand('disconnect')).toThrow(ConfigurationError);
    expect(() => local.guardProxyCommand('disconnect')).toThrow(REFUSAL);
  });
});

describe('localCollection.daemon', () => {
  it.each(['start', 'restart'] as const)('%s with a profile refuses, naming sync uninstall', async (name) => {
    const { ConfigurationError } = await import('@/utils/errors.js');
    const { daemon } = await collection();

    await expect(daemon[name]({ profile: 'work' })).rejects.toThrow(ConfigurationError);
    await expect(daemon[name]({ profile: 'work' })).rejects.toThrow(REFUSAL);
  });

  it('start with no daemon spawns the local one on the port given and prints its URL', async () => {
    await (await collection()).daemon.start({ port: '4555' });

    expect(await spawnedArgs()).toEqual([['--mode', 'local', '--gateway-key', 'codemie-proxy', '--state-file', stateFile(home), '--port', '4555']]);
    expect(log).toHaveBeenCalledWith('The local analytics proxy is running on http://127.0.0.1:4555.');
  });

  it('start with a live local daemon spawns nothing and prints its URL', async () => {
    await writeLiveState(home, { mode: 'local', port: 4002 });

    await (await collection()).daemon.start({});

    expect(await spawnedArgs()).toEqual([]);
    expect(log).toHaveBeenCalledWith('The local analytics proxy is running on http://127.0.0.1:4002.');
  });

  it('restart stops the live daemon and starts the local one on its port', async () => {
    const old = await writeLiveState(home, { mode: 'local', port: 4777 });

    await (await collection()).daemon.restart({});

    expect(isPidAlive(old)).toBe(false);
    expect(await spawnedArgs()).toEqual([['--mode', 'local', '--gateway-key', 'codemie-proxy', '--state-file', stateFile(home), '--port', '4777']]);
    expect(log).toHaveBeenCalledWith('The local analytics proxy is running on http://127.0.0.1:4777.');
  });

  it.each([
    ['start', (local: Awaited<ReturnType<typeof collection>>) => local.daemon.start({ profile: 'work' })],
    ['restart', (local: Awaited<ReturnType<typeof collection>>) => local.daemon.restart({ profile: 'work' })],
  ] as const)('%s with a --profile is refused and starts or stops nothing', async (_name, run) => {
    const running = await writeLiveState(home, { mode: 'local' });

    await expect(run(await collection())).rejects.toThrow(REFUSAL);
    expect(await spawnedArgs()).toEqual([]);
    expect(isPidAlive(running)).toBe(true);
  });
});

describe('localCollection.teardown', () => {
  async function wireClients(): Promise<void> {
    const { writeClaudeCodeOtlpConfig } = await import('../../../proxy/connectors/claude-code-otlp.js');
    const { writeCopilotCliOtlpConfig } = await import('../../../proxy/connectors/copilot-cli-otlp.js');
    await writeClaudeCodeOtlpConfig({ promptStatus: null, keepProjectList: true });
    await writeCopilotCliOtlpConfig({ keepProjectList: true });
  }

  it('removes the hooks, then under the daemon lock stops the local daemon, resolves the moves, removes the spool, the install and the marks last', async () => {
    const daemon = await writeLiveState(home, { mode: 'local' });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    await wireClients();
    const folder = join(home, 'analytics', 'sessions');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 's1.hooks.jsonl'), 'abc\ndef\n');
    writeFileSync(join(folder, 's1.moving'), JSON.stringify({
      lengths: { 's1.hooks.jsonl': 4 },
      from: { hooks: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 },
      upto: { hooks: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 },
      nowMs: 0,
    }));
    mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'spool', 's1.hooks.ndjson'), 'x\n');
    mkdirSync(join(home, 'analytics', 'excluded'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'excluded', 's2'), '');
    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    const { readCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    const local = await collection();
    const atRemoval: Record<string, unknown> = {};
    let launched: Promise<void> | undefined;
    const { isOwnerAlive } = await import('@/utils/processes.js');
    let parked!: () => void;
    const hookParked = new Promise<void>((resolve) => {
      parked = resolve;
    });
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    await local.teardown(async () => {
      Object.assign(atRemoval, {
        lockHeld: existsSync(join(home, 'proxy-daemon.lock')),
        daemonAlive: isPidAlive(daemon),
        claudeHooks: await hasClaudeCodeOtlpHooks(),
        copilotCliScope: await readCopilotConnectorScope('copilot-cli-otlp'),
        marker: existsSync(join(folder, 's1.moving')),
        folderFile: readFileSync(join(folder, 's1.hooks.jsonl'), 'utf-8'),
        spool: existsSync(join(home, 'analytics', 'spool')),
        excluded: existsSync(join(home, 'analytics', 'excluded')),
      });
      // A hook between the stop and the removal waits for the lock, then finds no settings. Its wait is held in the
      // judgement of the lock's holder, after its read of the lock file has closed, until the lock is released: no
      // handle of this process is open on the lock file when the release removes it.
      vi.mocked(isOwnerAlive).mockImplementation(async ({ pid }) => {
        if (pid !== process.pid) return isPidAlive(pid);
        parked();
        await gate;
        return true;
      });
      launched = local.launcher('claude-code-otlp', 'Stop');
      await hookParked;
      const { unlinkSync } = await import('node:fs');
      unlinkSync(join(home, 'analytics-sync.json'));
    });
    openGate();
    await launched;

    expect(atRemoval).toEqual({
      lockHeld: true,
      daemonAlive: false,
      claudeHooks: false,
      copilotCliScope: { kind: 'ok', value: { enabled: false } },
      marker: false,
      folderFile: 'abc\n',
      spool: false,
      excluded: true,
    });
    expect(existsSync(join(home, 'analytics', 'excluded'))).toBe(false);
    expect(await spawnedArgs()).toEqual([]);
    expect(existsSync(join(folder, 's1.hooks.jsonl'))).toBe(true);
    const claude = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf-8'));
    expect(claude.model).toBe('opus');
    expect(claude.env ?? {}).not.toHaveProperty('CLAUDE_CODE_ENABLE_TELEMETRY');
    expect(claude.env ?? {}).not.toHaveProperty('OTEL_LOGS_EXPORTER');
    expect(claude.env ?? {}).not.toHaveProperty('OTEL_EXPORTER_OTLP_ENDPOINT');
  });

  it("removes CodeMie's own telemetry env left after Claude Code's hooks were removed by hand", async () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
      model: 'opus',
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
        OTEL_LOGS_EXPORTER: 'otlp',
      },
    }, null, 2));

    await (await collection()).teardown(async () => undefined);

    const claude = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'));
    expect(claude.model).toBe('opus');
    expect(claude).not.toHaveProperty('env');
  });

  it('removes a CODEMIE_HOME of this home left after Claude Code\'s hooks were removed by hand, and keeps another one', async () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const settings = join(claudeDir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ model: 'opus', env: { CODEMIE_HOME: home } }, null, 2));

    await (await collection()).teardown(async () => undefined);

    expect(JSON.parse(readFileSync(settings, 'utf-8'))).toEqual({ model: 'opus' });

    const other = JSON.stringify({ model: 'opus', env: { CODEMIE_HOME: join(home, 'other') } }, null, 2);
    writeFileSync(settings, other);
    await (await collection()).teardown(async () => undefined);

    expect(readFileSync(settings, 'utf-8')).toBe(other);
  });

  it('leaves Claude Code settings with no CodeMie hook byte for byte, and their backup in place', async () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const own = JSON.stringify({
      env: {
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.invalid',
      },
    }, null, 2);
    writeFileSync(join(claudeDir, 'settings.json'), own);
    writeFileSync(join(claudeDir, 'settings.json.codemie-backup'), '{}');

    await (await collection()).teardown(async () => undefined);

    expect(readFileSync(join(claudeDir, 'settings.json'), 'utf-8')).toBe(own);
    expect(existsSync(join(claudeDir, 'settings.json.codemie-backup'))).toBe(true);
  });

  it("leaves byte for byte Claude Code settings with a pair of CodeMie's shape on another host and no CodeMie hook", async () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const own = JSON.stringify({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://analytics.example.invalid/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer user-own-token',
        USER_OWN_KEY: 'kept',
      },
    }, null, 2);
    writeFileSync(join(claudeDir, 'settings.json'), own);

    await (await collection()).teardown(async () => undefined);

    expect(readFileSync(join(claudeDir, 'settings.json'), 'utf-8')).toBe(own);
  });

  it('writes no Copilot scope record on a home that has none', async () => {
    await (await collection()).teardown(async () => undefined);

    expect(existsSync(join(home, 'copilot-connectors.json'))).toBe(false);
  });

  it('removes the Copilot CLI hook file when its scope record is gone', async () => {
    const { getCopilotCliHookFilePath, writeCopilotCliOtlpConfig } = await import('../../../proxy/connectors/copilot-cli-otlp.js');
    const { getCopilotConnectorsConfigPath } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotCliOtlpConfig({ keepProjectList: true });
    rmSync(getCopilotConnectorsConfigPath());

    await (await collection()).teardown(async () => undefined);

    expect(existsSync(getCopilotCliHookFilePath())).toBe(false);
  });

  it('removes the Copilot CLI hook file over a scope record that is not JSON, fails on that record, and a second run goes through', async () => {
    const { getCopilotCliHookFilePath, writeCopilotCliOtlpConfig } = await import('../../../proxy/connectors/copilot-cli-otlp.js');
    const { getCopilotConnectorsConfigPath } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotCliOtlpConfig({ keepProjectList: true });
    writeFileSync(getCopilotConnectorsConfigPath(), '{ not json');
    let removedInstall = false;
    const removeInstall = async (): Promise<void> => {
      removedInstall = true;
    };
    const local = await collection();

    await expect(local.teardown(removeInstall)).rejects.toThrow(
      `Copilot connector config is corrupt and was not changed: ${getCopilotConnectorsConfigPath()}`
    );
    expect(existsSync(getCopilotCliHookFilePath())).toBe(false);
    expect(removedInstall).toBe(false);

    await local.teardown(removeInstall);
    expect(removedInstall).toBe(true);
  });

  it('removes the CodeMie key of chat.hookFilesLocations when the Copilot Chat scope record is gone', async () => {
    const { getCopilotChatHookFilePath, getVsCodeChatSettingsPath, writeCopilotChatOtlpConfig } = await import(
      '../../../proxy/connectors/copilot-chat-otlp.js'
    );
    const { getCopilotConnectorsConfigPath } = await import('@/agents/core/copilot-connector-scope.js');
    await writeCopilotChatOtlpConfig({ keepProjectList: true });
    rmSync(getCopilotConnectorsConfigPath());
    rmSync(getCopilotChatHookFilePath());

    await (await collection()).teardown(async () => undefined);

    const settings = JSON.parse(readFileSync(getVsCodeChatSettingsPath(), 'utf-8')) as Record<string, unknown>;
    expect(settings['chat.hookFilesLocations']).toBeUndefined();
  });

  it('removes the Copilot Chat hook file an install that skipped Copilot Chat left, and a second run takes nothing', async () => {
    const { getCopilotChatHookFilePath, getVsCodeChatSettingsPath } = await import(
      '../../../proxy/connectors/copilot-chat-otlp.js'
    );
    const { writeCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    const hookFile = getCopilotChatHookFilePath();
    mkdirSync(join(hookFile, '..'), { recursive: true });
    writeFileSync(hookFile, JSON.stringify({ hooks: { SessionStart: [{ type: 'command', command: 'codemie hook' }] } }));
    await writeCopilotConnectorScope('copilot-chat-otlp', { enabled: false });
    mkdirSync(join(getVsCodeChatSettingsPath(), '..'), { recursive: true });
    writeFileSync(getVsCodeChatSettingsPath(), '{}');
    const local = await collection();

    expect(await local.teardown(async () => undefined)).toBe(true);
    expect(existsSync(hookFile)).toBe(false);

    expect(await local.teardown(async () => undefined)).toBe(false);
  });

  /** A live local daemon, a session in the local spool and an exclusion mark. */
  async function localLeftovers(): Promise<number> {
    const daemon = await writeLiveState(home, { mode: 'local' });
    mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'spool', 's1.hooks.ndjson'), 'x\n');
    mkdirSync(join(home, 'analytics', 'excluded'), { recursive: true });
    writeFileSync(join(home, 'analytics', 'excluded', 's2'), '');
    return daemon;
  }

  it('rejects on Claude Code settings that do not parse, before the daemon lock: the daemon, the spool, the marks and the settings stay', async () => {
    const daemon = await localLeftovers();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');
    const { ConfigurationError } = await import('@/utils/errors.js');
    const removeInstall = vi.fn(async () => undefined);

    await expect((await collection()).teardown(removeInstall)).rejects.toThrow(ConfigurationError);

    expect(isPidAlive(daemon)).toBe(true);
    expect(existsSync(join(home, 'analytics', 'spool', 's1.hooks.ndjson'))).toBe(true);
    expect(existsSync(join(home, 'analytics', 'excluded', 's2'))).toBe(true);
    expect(existsSync(join(home, 'analytics-sync.json'))).toBe(true);
    expect(removeInstall).not.toHaveBeenCalled();
  });

  it('keeps the marks when the removal throws, the spool gone, and a second run removes them', async () => {
    await localLeftovers();
    const local = await collection();

    await expect(local.teardown(async () => {
      throw new Error('job not removed');
    })).rejects.toThrow('job not removed');

    expect(existsSync(join(home, 'analytics', 'excluded', 's2'))).toBe(true);
    expect(existsSync(join(home, 'analytics', 'spool'))).toBe(false);

    await local.teardown(async () => undefined);
    expect(existsSync(join(home, 'analytics', 'excluded'))).toBe(false);
  });

  it('resolves when the marks cannot be removed after the removal ran', async () => {
    await localLeftovers();
    rmFailure.path = join(home, 'analytics', 'excluded');
    const removeInstall = vi.fn(async () => undefined);

    await expect((await collection()).teardown(removeInstall)).resolves.toBe(true);

    expect(removeInstall).toHaveBeenCalledOnce();
    expect(existsSync(join(home, 'analytics', 'excluded', 's2'))).toBe(true);
  });

  it.each([
    [
      "Claude Code's entries",
      async () => {
        // The entries name a running daemon's port; that daemon's state is gone before the teardown.
        await writeLiveState(home, { mode: 'local' });
        mkdirSync(join(home, '.claude'), { recursive: true });
        const { writeClaudeCodeOtlpConfig } = await import('../../../proxy/connectors/claude-code-otlp.js');
        await writeClaudeCodeOtlpConfig({ promptStatus: null, keepProjectList: true });
        rmSync(stateFile(home));
      },
    ],
    ['a live local daemon', async () => void (await writeLiveState(home, { mode: 'local' }))],
    ['the local spool', async () => mkdirSync(join(home, 'analytics', 'spool'), { recursive: true })],
    ['the exclusion marks', async () => mkdirSync(join(home, 'analytics', 'excluded'), { recursive: true })],
  ])('says it took something away when it removed %s', async (_name, stage) => {
    await stage();

    expect(await (await collection()).teardown(async () => undefined)).toBe(true);
  });

  it('says it took nothing away on a home with no entries, no local daemon, no spool and no marks', async () => {
    expect(await (await collection()).teardown(async () => undefined)).toBe(false);
  });

  it('clears the state of a local daemon that is not alive and says it took nothing away', async () => {
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(stateFile(home), JSON.stringify({
      pid: exited, port: 4001, url: 'http://127.0.0.1:4001', profile: '', gatewayKey: 'codemie-proxy', mode: 'local',
      startedAt: new Date().toISOString(),
    }));

    expect(await (await collection()).teardown(async () => undefined)).toBe(false);
    expect(existsSync(stateFile(home))).toBe(false);
  });

  it('leaves a live daemon that is not the local one running', async () => {
    const backend = await writeLiveState(home, { profile: 'work', targetUrl: 'https://codemie.example.invalid', provider: 'ai-run-sso' });
    const removeInstall = vi.fn(async () => undefined);

    await (await collection()).teardown(removeInstall);

    expect(isPidAlive(backend)).toBe(true);
    expect(removeInstall).toHaveBeenCalledOnce();
  });
});

describe('localCollection.uninstall through sync uninstall', () => {
  const asJob = (name: string, env: Record<string, string> = {}): { name: string; command: JobCommand } => ({
    name,
    command: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js', args: SYNC_ARGS, env },
  });

  /** `sync uninstall` with the local plan: `jobs` are the names that exist, `find` the search of the sync jobs. */
  async function uninstall(opts: {
    settings: SyncSettings | null;
    jobs?: string[];
    stuck?: string[];
    find?: () => Promise<{ name: string; command: JobCommand }[]>;
    settingsRemoved?: boolean;
  }): Promise<{ code: number; printed: string[]; unregistered: string[] }> {
    const { runUninstall } = await import('../../../analytics/sync/uninstall.js');
    const printed: string[] = [];
    const unregistered: string[] = [];
    const present = new Set(opts.jobs ?? []);
    const code = await runUninstall({
      loadSettings: async () => opts.settings,
      schedulerFor: (name) => scheduler({
        unregister: async () => {
          unregistered.push(name);
          return present.has(name) && !(opts.stuck ?? []).includes(name);
        },
      }),
      deleteSettings: async () => opts.settingsRemoved ?? opts.settings !== null,
      removeWorkingCopy: async () => false,
      print: (line) => printed.push(line),
      teardown: async (removeInstall) => {
        await removeInstall();
        return false;
      },
      plan: (await collection()).uninstall,
      findSyncJobs: opts.find ?? (async () => []),
    });
    return { code, printed, unregistered };
  }

  const KEPT = '  The last-sent markers (webhook and git) and the run log were kept.';
  const noSearch = async (): Promise<never> => {
    throw new Error('the search runs only for lost settings');
  };

  it('settings with a custom taskName: that job alone is removed, then the settings line', async () => {
    const result = await uninstall({ settings: { ...SETTINGS, taskName: 'my-sync' }, jobs: ['my-sync'], find: noSearch });

    expect(result.unregistered).toEqual(['my-sync']);
    expect(result.printed).toEqual(['Analytics sync uninstalled.', '  The OS job my-sync was removed.', '  The sync settings were removed.', KEPT]);
  });

  it('loaded settings whose job is gone: the not-found line and the settings line', async () => {
    const result = await uninstall({ settings: SETTINGS, find: noSearch });

    const name = defaultSchedulerName(process.platform);
    expect(result.printed).toEqual(['Analytics sync uninstalled.', `  No OS job named ${name} was found.`, '  The sync settings were removed.', KEPT]);
  });

  it('lost settings and one sync job found: it is removed and named, no settings line', async () => {
    const result = await uninstall({ settings: null, jobs: ['orphan'], find: async () => [asJob('orphan', { CODEMIE_HOME: home })] });

    expect(result.unregistered).toEqual(['orphan']);
    expect(result.printed).toEqual(['Analytics sync uninstalled.', '  The OS job orphan was removed.', KEPT]);
    expect(result.code).toBe(0);
  });

  it('lost settings and two sync jobs found: both removed, a line each', async () => {
    const result = await uninstall({
      settings: null,
      jobs: ['a', 'b'],
      find: async () => [asJob('a', { CODEMIE_HOME: home }), asJob('b', { CODEMIE_HOME: home })],
    });

    expect(result.printed).toEqual(['Analytics sync uninstalled.', '  The OS job a was removed.', '  The OS job b was removed.', KEPT]);
    expect(result.code).toBe(0);
  });

  it('settings written as {} (removed) and none found: the no-job line and the settings line', async () => {
    const result = await uninstall({ settings: null, settingsRemoved: true });

    expect(result.printed).toEqual(['Analytics sync uninstalled.', '  No OS job of analytics sync was found.', '  The sync settings were removed.', KEPT]);
  });

  it('lost settings, nothing found and nothing taken away: nothing to remove', async () => {
    const result = await uninstall({ settings: null });

    expect(result.printed).toEqual(['Nothing to remove: analytics sync is not installed.']);
  });

  it('a found job that could not be removed is said so, never not found', async () => {
    const result = await uninstall({ settings: null, jobs: ['orphan'], stuck: ['orphan'], find: async () => [asJob('orphan', { CODEMIE_HOME: home })] });

    expect(result.printed[0]).toBe('Analytics sync uninstalled, but an OS job could not be removed.');
    expect(result.printed).toContain('  The OS job orphan could not be removed.');
    expect(result.code).toBe(1);
  });

  it('lost settings: a job of another home is not asked', async () => {
    const result = await uninstall({ settings: null, jobs: ['theirs'], find: async () => [asJob('theirs', { CODEMIE_HOME: join(home, 'other') })] });

    expect(result.unregistered).toEqual([]);
  });

  it('lost settings under a home override: a job with no env is asked under the default name alone', async () => {
    const defaultName = defaultSchedulerName(process.platform);
    const result = await uninstall({ settings: null, jobs: [defaultName, 'custom'], find: async () => [asJob('custom'), asJob(defaultName)] });

    expect(result.unregistered).toEqual([defaultName]);
  });

  it('lost settings with no home override: a job with no env is asked whatever its name', async () => {
    vi.stubEnv('CODEMIE_HOME', '');
    const result = await uninstall({ settings: null, jobs: ['custom'], find: async () => [asJob('custom')] });

    expect(result.unregistered).toEqual(['custom']);
  });

  it.each([
    ['relative', (dir: string) => relative(process.cwd(), dir)],
    ['with a trailing separator', (dir: string) => `${dir}${sep}`],
  ])('lost settings: a job whose CODEMIE_HOME is this home is asked when the override is written %s', async (_label, write) => {
    vi.stubEnv('CODEMIE_HOME', write(home));
    const result = await uninstall({ settings: null, jobs: ['mine'], find: async () => [asJob('mine', { CODEMIE_HOME: home })] });

    expect(result.unregistered).toEqual(['mine']);
  });
});

describe('localCollection.beforeConnect', () => {
  /** The settings file of the machine: the local settings and a key another program keeps there. */
  const STORED = JSON.stringify({ ...SETTINGS, otherProgram: { kept: true } }, null, 1);
  const settingsFile = (): string => join(home, 'analytics-sync.json');
  const spool = (): string => join(home, 'analytics', 'spool');
  const excluded = (): string => join(home, 'analytics', 'excluded');
  const folder = (): string => join(home, 'analytics', 'sessions');
  const lockFile = (): string => join(home, 'proxy-daemon.lock');

  /** A local machine: its live daemon, a session still open in the spool, an exclusion mark, two clients wired. */
  async function localMachine(): Promise<number> {
    writeFileSync(settingsFile(), STORED);
    const daemon = await writeLiveState(home, { mode: 'local' });
    mkdirSync(spool(), { recursive: true });
    const event = { type: 'agent.session.start', session_id: 's1', event_id: 'e1', timestamp: new Date().toISOString() };
    writeFileSync(join(spool(), 's1.hooks.ndjson'), JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) }) + '\n');
    mkdirSync(excluded(), { recursive: true });
    writeFileSync(join(excluded(), 's2'), '');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    const { writeClaudeCodeOtlpConfig } = await import('../../../proxy/connectors/claude-code-otlp.js');
    const { writeCopilotCliOtlpConfig } = await import('../../../proxy/connectors/copilot-cli-otlp.js');
    await writeClaudeCodeOtlpConfig({ promptStatus: null, keepProjectList: true });
    await writeCopilotCliOtlpConfig({ keepProjectList: true });
    return daemon;
  }

  const printed = (): string => log.mock.calls.map((call) => String(call[0])).join('\n');

  afterEach(() => {
    vi.doUnmock('../../../analytics/sync/config-store.js');
    vi.doUnmock('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js');
  });

  it('shows the replacement, the daily delivery and the clients whose entries go, then asks', async () => {
    await localMachine();
    asked.prompt.mockResolvedValue({ confirm: false });

    await (await collection()).beforeConnect({ targets: ['vscode'], yes: false });

    expect(printed()).toContain('the project connection replaces it');
    expect(printed()).toContain('still delivered by the daily job');
    expect(printed()).toContain('Claude Code, Copilot CLI');
    expect(asked.prompt.mock.calls[0][0][0]).toMatchObject({ type: 'list', message: 'Replace the local analytics folder?' });
  });

  it('a client the connect form writes itself is not named', async () => {
    await localMachine();
    asked.prompt.mockResolvedValue({ confirm: false });

    await (await collection()).beforeConnect({ targets: ['claudeCodeOtlp'], yes: false });

    expect(printed()).toContain('Copilot CLI');
    expect(printed()).not.toContain('Claude Code,');
  });

  it('Decline → null: no write, no stop, no removal', async () => {
    const daemon = await localMachine();
    asked.prompt.mockResolvedValue({ confirm: false });

    await expect((await collection()).beforeConnect({ targets: ['vscode'], yes: false })).resolves.toBeNull();

    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
    expect(isPidAlive(daemon)).toBe(true);
    expect(existsSync(join(spool(), 's1.hooks.ndjson'))).toBe(true);
    expect(existsSync(excluded())).toBe(true);
    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    expect(await hasClaudeCodeOtlpHooks()).toBe(true);
    expect(printed()).toContain('The local analytics folder was not replaced.');
  });

  it('S3a CR-028: --yes line is printed after the replacement, not before', async () => {
    await localMachine();

    const leave = await (await collection()).beforeConnect({ targets: ['vscode'], yes: true });

    expect(asked.prompt).not.toHaveBeenCalled();
    expect(printed()).not.toContain('Local analytics folder replaced by the project connection.');

    await leave?.finish(new Set(['vscode']));

    expect(log).toHaveBeenCalledOnce();
    expect(printed()).toContain('Local analytics folder replaced by the project connection.');
  });

  it('S3a CR-028: a --yes connect that wires nothing never says the folder was replaced', async () => {
    await localMachine();

    const leave = await (await collection()).beforeConnect({ targets: ['vscode'], yes: true });
    await leave?.restore();

    expect(printed()).not.toContain('Local analytics folder replaced by the project connection.');
    expect(printed()).toContain('Nothing was connected: this machine stays in the local analytics mode.');
  });

  it('non-interactive without --yes stops with a ConfigurationError and changes nothing', async () => {
    const daemon = await localMachine();
    asked.nonInteractive = true;
    const { ConfigurationError } = await import('@/utils/errors.js');

    await expect((await collection()).beforeConnect({ targets: ['vscode'], yes: false })).rejects.toThrow(ConfigurationError);

    expect(asked.prompt).not.toHaveBeenCalled();
    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
    expect(isPidAlive(daemon)).toBe(true);
    expect(existsSync(spool())).toBe(true);
  });

  it('under the daemon lock: stops the local daemon, moves the spool ignoring the grace, then writes the settings without local; the spool and the marks go at finish()', async () => {
    const daemon = await localMachine();
    const steps: Array<Record<string, unknown>> = [];
    vi.doMock('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js')>();
      return {
        ...actual,
        sweepToFolder: vi.fn(async (options?: { ignoreGrace?: boolean }) => {
          steps.push({ step: 'move', options, lockHeld: existsSync(lockFile()), daemonAlive: isPidAlive(daemon), spool: existsSync(spool()) });
          return actual.sweepToFolder(options);
        }),
      };
    });
    vi.doMock('../../../analytics/sync/config-store.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../analytics/sync/config-store.js')>();
      return {
        ...actual,
        writeSyncSettings: vi.fn(async (settings: SyncSettings, path?: string) => {
          steps.push({
            step: 'write',
            lockHeld: existsSync(lockFile()),
            spool: existsSync(spool()),
            excluded: existsSync(excluded()),
            moved: existsSync(join(folder(), 's1.hooks.jsonl')),
          });
          return actual.writeSyncSettings(settings, path);
        }),
      };
    });
    const local = await collection();

    const leave = await local.beforeConnect({ targets: ['vscode'], yes: true });

    expect(leave).not.toBeNull();
    expect(steps).toEqual([
      { step: 'move', options: { ignoreGrace: true }, lockHeld: true, daemonAlive: false, spool: true },
      { step: 'write', lockHeld: true, spool: true, excluded: true, moved: true },
    ]);
    // Until something is wired the leave can be undone: the spool and the exclusion marks are still there.
    expect(existsSync(spool())).toBe(true);
    expect(existsSync(join(excluded(), 's2'))).toBe(true);
    const { local: _local, ...rest } = JSON.parse(STORED) as Record<string, unknown>;
    expect(JSON.parse(readFileSync(settingsFile(), 'utf-8'))).toEqual({ ...rest, localSwitchTried: true });
    // A hook firing now finds no local mode: it does not bring the local daemon back.
    await local.launcher('claude-code-otlp', 'Stop');
    expect(await spawnedArgs()).toEqual([]);
  });

  it('restore() puts the machine back as a local one: the settings text, the exclusion marks and the local hooks as they were, and says so', async () => {
    await localMachine();
    const leave = await (await collection()).beforeConnect({ targets: ['vscode'], yes: true });

    await leave?.restore();

    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf-8')).local).toBe(true);
    expect(existsSync(join(excluded(), 's2'))).toBe(true);
    expect(existsSync(spool())).toBe(true);
    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    expect(await hasClaudeCodeOtlpHooks()).toBe(true);
    expect(printed()).toContain('Nothing was connected: this machine stays in the local analytics mode.');
  });

  it('a connect stopped by the project access check after the leave is undone: the settings back, the machine stays local', async () => {
    await localMachine();
    const leave = await (await collection()).beforeConnect({ targets: ['claudeCodeOtlp'], yes: true });
    const { ConfigurationError } = await import('@/utils/errors.js');
    // The stop connect throws when the signed-in account does not hold the project (connect-destination's access check).
    const connect = async (): Promise<never> => {
      throw new ConfigurationError('The account w@example.com does not hold project "work-proj". Nothing was saved.');
    };

    // As `connectAfterLeave` does: a connect that throws undoes the leave.
    await expect(connect().catch(async (error: unknown) => {
      await leave?.restore();
      throw error;
    })).rejects.toThrow(ConfigurationError);

    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
    expect(existsSync(spool())).toBe(true);
    expect(existsSync(join(excluded(), 's2'))).toBe(true);
    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    expect(await hasClaudeCodeOtlpHooks()).toBe(true);
    expect(printed()).toContain('this machine stays in the local analytics mode');
  });

  it('finish() removes the spool and the exclusion marks, and the local entries of the clients the connect did not wire', async () => {
    await localMachine();
    const leave = await (await collection()).beforeConnect({ targets: ['claudeCodeOtlp'], yes: true });

    await leave?.finish(new Set(['claudeCodeOtlp']));

    expect(existsSync(spool())).toBe(false);
    expect(existsSync(excluded())).toBe(false);
    expect(existsSync(join(folder(), 's1.hooks.jsonl'))).toBe(true);
    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    const { readCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    expect(await hasClaudeCodeOtlpHooks()).toBe(true);
    expect(await readCopilotConnectorScope('copilot-cli-otlp')).toEqual({ kind: 'ok', value: { enabled: false } });
  });

  it('finish() removes the local entries of a client the form named but the connect did not wire (declined, skipped or failed)', async () => {
    await localMachine();
    const leave = await (await collection()).beforeConnect({ targets: ['claudeCodeOtlp', 'vscode'], yes: true });

    await leave?.finish(new Set(['vscode']));

    const { hasClaudeCodeOtlpHooks } = await import('../../../proxy/connectors/claude-code-otlp.js');
    expect(await hasClaudeCodeOtlpHooks()).toBe(false);
  });

  it('a session the final move could not move stops the leave: the spool, the marks and the settings stay', async () => {
    await localMachine();
    // A move marker that is no marker: the sweep leaves its session in the spool and goes on.
    mkdirSync(folder(), { recursive: true });
    writeFileSync(join(folder(), 's1.moving'), 'not a marker');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const leaving = (await collection()).beforeConnect({ targets: ['vscode'], yes: true });

    await expect(leaving).rejects.toThrow(ConfigurationError);
    await expect(leaving).rejects.toThrow(/could not be moved into the analytics folder \(s1\)/);
    expect(existsSync(join(spool(), 's1.hooks.ndjson'))).toBe(true);
    expect(existsSync(join(excluded(), 's2'))).toBe(true);
    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
  });

  it('a form with no target asks nothing and leaves nothing', async () => {
    const daemon = await localMachine();

    const leave = await (await collection()).beforeConnect({ targets: [], yes: false });

    expect(leave).not.toBeNull();
    expect(asked.prompt).not.toHaveBeenCalled();
    expect(readFileSync(settingsFile(), 'utf-8')).toBe(STORED);
    expect(isPidAlive(daemon)).toBe(true);
  });
});
