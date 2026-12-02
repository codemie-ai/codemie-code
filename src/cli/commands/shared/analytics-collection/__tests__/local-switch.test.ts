/**
 * The one-time switch of a scheduled run to the local mode: every condition that keeps it from running, with its deps
 * faked; and the real step on a home of its own with stand-in daemon processes.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SyncConfigError } from '@/utils/errors.js';
import type { SyncSettings } from '../../../analytics/sync/types.js';
import type { BorderFacts } from '../border.js';
import type { LocalSwitchDeps, LocalSwitchOutcome } from '../local-switch.js';
import { setUpHome, spawnedArgs, stateFile, tearDownHome, writeLiveState } from './stand.js';

vi.mock('@/utils/processes.js', async (importOriginal) => {
  const { isPidAlive: alive, standInSpawn } = await import('./stand.js');
  return {
    ...(await importOriginal<typeof import('@/utils/processes.js')>()),
    spawnDetached: vi.fn(standInSpawn),
    // The start-time comparison runs `ps`: a live pid is the daemon.
    isOwnerAlive: vi.fn(async ({ pid }: { pid: number }) => alive(pid)),
    // An empty PATH, as under the job: no client's binary is found.
    getCommandPath: vi.fn(async () => null),
  };
});
vi.mock('@/utils/cli-updater.js', async (importOriginal) => {
  const { OWN_VERSION } = await import('./stand.js');
  return {
    ...(await importOriginal<typeof import('@/utils/cli-updater.js')>()),
    getCurrentCliVersion: vi.fn(async () => OWN_VERSION),
  };
});

const SETTINGS: SyncSettings = {
  webhookUrl: 'https://hooks.example.invalid/abc?sig=FAKE',
  format: 'json',
  includeExternal: 'always',
  at: '03:00',
};
const NO_BORDER: BorderFacts = { local: false, profiles: [], connectors: [] };
const NOT_TURNED_ON =
  '  Local mode:       not turned on — no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat); the JSON report is delivered';

let home: string;
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
  vi.clearAllMocks();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await tearDownHome(home);
});

async function switchToLocalOnce(deps?: LocalSwitchDeps): Promise<LocalSwitchOutcome | null> {
  return (await import('../local-switch.js')).switchToLocalOnce(deps);
}

/** Every dep faked: a machine with the JSON-report install, no border and no trace; the plan stands down. */
function fakeDeps(overrides: Partial<LocalSwitchDeps> = {}, settings: unknown = SETTINGS): {
  deps: LocalSwitchDeps;
  events: string[];
  written: SyncSettings[];
  planSettings: SyncSettings[];
} {
  const events: string[] = [];
  const written: SyncSettings[] = [];
  const planSettings: SyncSettings[] = [];
  const deps: LocalSwitchDeps = {
    readSettingsRaw: async () => JSON.stringify(settings),
    loadSettings: async () => settings as SyncSettings | null,
    loadUserEmail: async () => undefined,
    readConnectionRecord: async () => null,
    readState: async () => null,
    writeSettings: async (value) => {
      events.push('write');
      written.push(value);
    },
    readBorder: async () => NO_BORDER,
    applyPlan: async (_planDeps, value) => {
      events.push('plan');
      planSettings.push(value);
      return { applied: [], summary: [NOT_TURNED_ON], stoodDown: true, partial: false };
    },
    found: async () => false,
    platform: 'darwin',
    ...overrides,
  };
  return { deps, events, written, planSettings };
}

describe('switchToLocalOnce — the conditions', () => {
  it.each([
    ['local: true', { settings: { ...SETTINGS, local: true } }],
    ['localSwitchTried: true', { settings: { ...SETTINGS, localSwitchTried: true } }],
    ['never', { settings: { ...SETTINGS, includeExternal: 'never' } }],
    ['windows on darwin', { settings: { ...SETTINGS, includeExternal: 'windows' }, platform: 'darwin' }],
    ['windows on linux', { settings: { ...SETTINGS, includeExternal: 'windows' }, platform: 'linux' }],
    ['an includeExternal of "Always"', { settings: { ...SETTINGS, includeExternal: 'Always' } }],
    ['no settings', { settings: null }],
  ] as const)('%s → null, nothing written', async (_name, { settings, ...rest }) => {
    const { deps, events } = fakeDeps(rest as Partial<LocalSwitchDeps>, settings);

    await expect(switchToLocalOnce(deps)).resolves.toBeNull();
    expect(events).toEqual([]);
  });

  it.each<[string, Partial<LocalSwitchDeps>]>([
    ['a load that rejects', { loadSettings: async () => Promise.reject(new SyncConfigError('not valid JSON')) }],
    ['a raw read that rejects', { readSettingsRaw: async () => Promise.reject(new Error('EACCES')) }],
    ['a CLI profile and no connection', { readBorder: async () => ({ ...NO_BORDER, profiles: ['work'] }) }],
    ['a connected client', { readBorder: async () => ({ ...NO_BORDER, connectors: ['Claude Code'] }) }],
    ['a SyncConfigError from the border read', { readBorder: async () => Promise.reject(new SyncConfigError('not valid JSON')) }],
    ['a userEmail in the global config', { loadUserEmail: async () => 'dev@example.com' }],
    ['a loadUserEmail that rejects', { loadUserEmail: async () => Promise.reject(new Error('boom')) }],
    ['a connection record with a profile', { readConnectionRecord: async () => ({ version: 1, profile: 'work', updatedAt: '' }) }],
    [
      'a daemon state with a targetUrl and a dead pid',
      {
        readState: async () => ({
          pid: 999_999_999,
          port: 4001,
          url: 'http://127.0.0.1:4001',
          profile: 'work',
          gatewayKey: 'codemie-proxy',
          targetUrl: 'https://codemie.example.invalid',
          startedAt: '2026-11-30T03:00:00.000Z',
        }),
      },
    ],
  ])('%s → null, nothing written', async (_name, overrides) => {
    const { deps, events } = fakeDeps(overrides);

    await expect(switchToLocalOnce(deps)).resolves.toBeNull();
    expect(events).toEqual([]);
  });

  it.each<[string, NodeJS.Platform]>([
    ['windows', 'win32'],
    ['always', 'darwin'],
    ['always', 'linux'],
    ['always', 'win32'],
  ])('%s on %s → the step runs', async (includeExternal, platform) => {
    const { deps, events } = fakeDeps({ platform }, { ...SETTINGS, includeExternal });

    await expect(switchToLocalOnce(deps)).resolves.not.toBeNull();
    expect(events).toEqual(['write', 'plan']);
  });

  it('settings changed between the load and the write → null, nothing written', async () => {
    let reads = 0;
    const { deps, events } = fakeDeps({
      readSettingsRaw: async () => (reads++ === 0 ? JSON.stringify(SETTINGS) : JSON.stringify({ ...SETTINGS, at: '04:00' })),
    });

    await expect(switchToLocalOnce(deps)).resolves.toBeNull();
    expect(events).toEqual([]);
  });

  it('a write that rejects → null, no plan run', async () => {
    const { deps, events } = fakeDeps({ writeSettings: async () => Promise.reject(new Error('EROFS')) });

    await expect(switchToLocalOnce(deps)).resolves.toBeNull();
    expect(events).toEqual([]);
  });
});

describe('switchToLocalOnce — the attempt', () => {
  it('writes the flag before the plan runs, and the plan gets the settings that hold it', async () => {
    const { deps, events, written, planSettings } = fakeDeps();

    await switchToLocalOnce(deps);

    expect(events).toEqual(['write', 'plan']);
    expect(written).toEqual([{ ...SETTINGS, localSwitchTried: true }]);
    expect(planSettings).toEqual([{ ...SETTINGS, localSwitchTried: true }]);
  });

  it('a stored key the loader does not model → the settings written first keep it beside the flag', async () => {
    const { deps, written } = fakeDeps({ readSettingsRaw: async () => JSON.stringify({ ...SETTINGS, window: '7d' }) });

    await switchToLocalOnce(deps);

    expect(written[0]).toMatchObject({ window: '7d', localSwitchTried: true });
  });

  it('a stored key the loader normalises → the settings written first hold the loaded value beside the other stored keys', async () => {
    const { deps, written } = fakeDeps({ readSettingsRaw: async () => JSON.stringify({ ...SETTINGS, format: 'csv', window: '7d' }) });

    await switchToLocalOnce(deps);

    expect(written[0]).toMatchObject({ format: 'json', window: '7d' });
  });

  it('a plan that fails → "not turned on" with the failure\'s line; the settings written hold the flag and no local', async () => {
    const { deps, written } = fakeDeps({
      applyPlan: async (planDeps) => {
        planDeps.print('Install failed: the local proxy did not start');
        return null;
      },
    });

    await expect(switchToLocalOnce(deps)).resolves.toEqual({
      outcome: 'warn',
      text: 'local analytics mode not turned on: Install failed: the local proxy did not start',
    });
    expect(written.at(-1)).toEqual({ ...SETTINGS, localSwitchTried: true });
    expect(written.at(-1)).not.toHaveProperty('local');
  });

  it('a plan that stands down with one client skipped → warn, "not turned on" with that client\'s reason', async () => {
    const { deps } = fakeDeps({
      applyPlan: async () => ({
        applied: [],
        summary: [NOT_TURNED_ON, '  Skipped:          Claude Code — its settings already set OTEL_LOGS_EXPORTER'],
        stoodDown: true,
        partial: true,
      }),
    });

    await expect(switchToLocalOnce(deps)).resolves.toEqual({
      outcome: 'warn',
      text:
        'local analytics mode not turned on: Local mode:       not turned on — no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat); the JSON report is delivered; ' +
        'Skipped:          Claude Code — its settings already set OTEL_LOGS_EXPORTER',
    });
  });

  it('a plan that stands down with no client skipped → ok, "not turned on"', async () => {
    const { deps } = fakeDeps();

    await expect(switchToLocalOnce(deps)).resolves.toEqual({
      outcome: 'ok',
      text:
        'local analytics mode not turned on: Local mode:       not turned on — no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat); the JSON report is delivered',
    });
  });

  it('a plan that succeeds → ok, "turned on" with its summary', async () => {
    const { deps } = fakeDeps({
      applyPlan: async () => ({
        applied: [],
        summary: ['  Mode:             local — delivers the OTLP files', '  Clients set up:   Claude Code'],
        stoodDown: false,
        partial: false,
      }),
    });

    await expect(switchToLocalOnce(deps)).resolves.toEqual({
      outcome: 'ok',
      text: 'local analytics mode turned on: Mode:             local — delivers the OTLP files; Clients set up:   Claude Code',
    });
  });

  it('a run that turned the mode on sets localSwitchNotice, keeping the other keys', async () => {
    const { deps, written } = fakeDeps({
      applyPlan: async () => ({ applied: [], summary: ['x'], stoodDown: false, partial: false }),
    }, { ...SETTINGS, foreign: 1 });

    await switchToLocalOnce(deps);

    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({ foreign: 1, localSwitchTried: true, localSwitchNotice: true });
  });

  it('a stood-down run does not set localSwitchNotice', async () => {
    const { deps, written } = fakeDeps();

    await switchToLocalOnce(deps);

    expect(written).toHaveLength(1);
    expect(written.some((value) => value.localSwitchNotice === true)).toBe(false);
  });

  it('a plan that turns the mode on with one client skipped → warn, "turned on"', async () => {
    const { deps } = fakeDeps({
      applyPlan: async () => ({
        applied: [],
        summary: [
          '  Mode:             local — delivers the OTLP files',
          '  Clients set up:   Copilot CLI',
          '  Skipped:          Claude Code — its settings already set OTEL_LOGS_EXPORTER',
        ],
        stoodDown: false,
        partial: true,
      }),
    });

    const result = await switchToLocalOnce(deps);

    expect(result?.outcome).toBe('warn');
    expect(result?.text.startsWith('local analytics mode turned on: ')).toBe(true);
  });
});

describe('switchToLocalOnce — the real step on a home of its own', () => {
  const settingsPath = (): string => join(home, 'analytics-sync.json');
  const writeConfig = (config: unknown): void => writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify(config));
  const files = (): string[] =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(home, join(entry.parentPath, entry.name)))
      .sort();

  it('Claude Code found by its folder alone is set up; the settings end with local and the flag, no localJob; a second call does nothing', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    mkdirSync(join(home, '.claude'));

    const result = await switchToLocalOnce();

    expect(result?.outcome).toBe('ok');
    expect(result?.text.startsWith('local analytics mode turned on: ')).toBe(true);
    expect(result?.text).toContain('Clients set up:   Claude Code');
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ local: true, localSwitchTried: true });
    expect(saved).not.toHaveProperty('localJob');
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true);

    const bytes = readFileSync(settingsPath(), 'utf-8');
    await expect(switchToLocalOnce()).resolves.toBeNull();
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(bytes);
  });

  it('a Claude Code folder whose settings.json does not parse and no other client → warn, "not turned on" with the skip', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');

    const result = await switchToLocalOnce();

    expect(result?.outcome).toBe('warn');
    expect(result?.text.startsWith('local analytics mode not turned on: ')).toBe(true);
    expect(result?.text).toContain('Skipped:');
  });

  it('Claude Code skipped for a settings.json that does not parse, Copilot CLI set up by its folder → warn, "turned on" with the skip', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');
    mkdirSync(join(home, '.copilot'));

    const result = await switchToLocalOnce();

    expect(result?.outcome).toBe('warn');
    expect(result?.text.startsWith('local analytics mode turned on: ')).toBe(true);
    expect(result?.text).toContain('Clients set up:   Copilot CLI');
    expect(result?.text).toContain('Skipped:          Claude Code');
  });

  const COLLECTOR_KEYS = { window: '7d', codemieBin: '/opt/tools/codemie', staleDays: 3 };

  it("the collector's own keys in the settings and a Claude Code folder → turned on; the saved file keeps them with local and the flag", async () => {
    writeFileSync(settingsPath(), JSON.stringify({ ...SETTINGS, ...COLLECTOR_KEYS }));
    mkdirSync(join(home, '.claude'));

    const result = await switchToLocalOnce();

    expect(result?.text.startsWith('local analytics mode turned on: ')).toBe(true);
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ ...COLLECTOR_KEYS, local: true, localSwitchTried: true });
  });

  it("the collector's own keys in the settings and no client → not turned on; the saved file keeps them with the flag, no local", async () => {
    writeFileSync(settingsPath(), JSON.stringify({ ...SETTINGS, ...COLLECTOR_KEYS }));

    const result = await switchToLocalOnce();

    expect(result?.text.startsWith('local analytics mode not turned on: ')).toBe(true);
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ ...COLLECTOR_KEYS, localSwitchTried: true });
    expect(saved).not.toHaveProperty('local');
  });

  it('keeps: a JSON-report install on a machine whose global config holds a profile — the same bytes, no file made', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    writeConfig({ version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } });
    mkdirSync(join(home, '.claude'));
    const bytes = readFileSync(settingsPath(), 'utf-8');
    const before = files();

    await expect(switchToLocalOnce()).resolves.toBeNull();

    expect(readFileSync(settingsPath(), 'utf-8')).toBe(bytes);
    expect(files()).toEqual(before);
    expect(await spawnedArgs()).toEqual([]);
  });

  it('keeps: a JSON-report install on a machine with no profile and a live proxy with an upstream — the same bytes, no file made', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    await writeLiveState(home, { port: 4321, targetUrl: 'https://codemie.example.invalid', provider: 'ai-run-sso', profile: 'p' });
    mkdirSync(join(home, '.claude'));
    const bytes = readFileSync(settingsPath(), 'utf-8');
    const before = files();

    await expect(switchToLocalOnce()).resolves.toBeNull();

    expect(readFileSync(settingsPath(), 'utf-8')).toBe(bytes);
    expect(files()).toEqual(before);
    expect(await spawnedArgs()).toEqual([]);
  });

  it('keeps: no profile, a global config with only userEmail — the same bytes, no hooks file, no daemon', async () => {
    writeFileSync(settingsPath(), JSON.stringify(SETTINGS));
    writeConfig({ version: 2, activeProfile: 'default', profiles: {}, userEmail: 'dev@example.com' });
    mkdirSync(join(home, '.claude'));
    const bytes = readFileSync(settingsPath(), 'utf-8');

    await expect(switchToLocalOnce()).resolves.toBeNull();

    expect(readFileSync(settingsPath(), 'utf-8')).toBe(bytes);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    expect(existsSync(stateFile(home))).toBe(false);
    expect(await spawnedArgs()).toEqual([]);
  });
});
