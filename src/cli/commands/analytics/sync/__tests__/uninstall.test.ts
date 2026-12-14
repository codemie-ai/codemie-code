import { describe, expect, it, vi } from 'vitest';

import { runUninstall } from '../uninstall.js';
import type { UninstallDeps } from '../uninstall.js';
import {
  defaultSchedulerName,
  manualRemoveCommand,
  type JobCommand,
  type Scheduler,
  type TaskPresence,
  type UnregisterResult
} from '../scheduler/index.js';
import type { SyncSettings } from '../types.js';

function schedulerReturning(present: boolean): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => ({ removed: present }),
    query: async () => 'disabled',
    exists: async () => 'absent',
    saveDefinition: async () => null,
    restoreDefinition: async () => undefined,
    command: async () => null,
  };
}

interface Harness {
  deps: UninstallDeps;
  printed: string[];
  unregister: ReturnType<typeof vi.fn>;
  deleteSettings: ReturnType<typeof vi.fn>;
  writeNameOnlySettings: ReturnType<typeof vi.fn>;
  removeWorkingCopy: ReturnType<typeof vi.fn>;
}

function makeDeps(overrides: Partial<UninstallDeps> = {}): Harness {
  const printed: string[] = [];
  const unregister = vi.fn(async (): Promise<UnregisterResult> => ({ removed: true }));
  const deleteSettings = vi.fn(async () => true);
  const writeNameOnlySettings = vi.fn(async (_taskName: string, _taskNames: string[]) => undefined);
  const removeWorkingCopy = vi.fn(async () => true);

  const schedulerFor = vi.fn(
    (): Scheduler => ({
      preflight: async () => undefined,
      register: async () => ({}),
      unregister: (...args: []) => unregister(...args),
      query: async () => 'disabled',
      exists: async () => 'absent',
      saveDefinition: async () => null,
      restoreDefinition: async () => undefined,
      command: async () => null,
    })
  );

  const deps: UninstallDeps = {
    loadSettings: async () => null,
    schedulerFor,
    deleteSettings,
    readSettingsRaw: async () => null,
    writeNameOnlySettings,
    removeWorkingCopy,
    print: (line: string): void => {
      printed.push(line);
    },
    ...overrides,
  };

  return { deps, printed, unregister, deleteSettings, writeNameOnlySettings, removeWorkingCopy };
}

/** The command of a job whose argv is `[node, entry, ...args]`; `null` stays unreadable. */
function asCommand(argv: string[] | null): JobCommand | null {
  return argv === null ? null : { node: argv[0], entry: argv[1], args: argv.slice(2), env: {} };
}

const CLI_ARGS = ['/usr/bin/node', '/home/dev/.codemie/bin/codemie.js', 'analytics', 'sync', 'run', '--scheduled'];
const FOREIGN_ARGS = ['/usr/bin/node', 'other.exe'];
const SETTINGS: SyncSettings = { webhookUrl: 'https://hooks.example.invalid/abc', at: '03:00' } as SyncSettings;

/** A scheduler whose job exists and whose definition reads as `args` (`null` = unreadable). */
function jobRunning(args: string[] | null): { scheduler: Scheduler; unregister: ReturnType<typeof vi.fn> } {
  const unregister = vi.fn(async () => ({ removed: true }));
  const scheduler: Scheduler = {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister,
    query: async () => 'enabled',
    exists: async () => 'present',
    command: async () => asCommand(args),
    saveDefinition: async () => null,
    restoreDefinition: async () => undefined,
  };
  return { scheduler, unregister };
}

describe('runUninstall - job ownership', () => {
  it('unregisters a job that runs the CLI scheduled sync', async () => {
    const { scheduler, unregister } = jobRunning(CLI_ARGS);
    const { deps } = makeDeps({ loadSettings: async () => SETTINGS, schedulerFor: () => scheduler });

    expect(await runUninstall(deps)).toBe(0);
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('keeps a readable foreign job under the default name, says so, and still removes settings and working copy', async () => {
    const { scheduler, unregister } = jobRunning(FOREIGN_ARGS);
    const harness = makeDeps({ loadSettings: async () => null, schedulerFor: () => scheduler });

    expect(await runUninstall(harness.deps)).toBe(0);

    expect(unregister).not.toHaveBeenCalled();
    expect(harness.deleteSettings).toHaveBeenCalledTimes(1);
    expect(harness.removeWorkingCopy).toHaveBeenCalledTimes(1);
    const output = harness.printed.join('\n');
    expect(output).toMatch(/kept.*not a CodeMie/i);
    expect(output).toContain(`The OS task ${defaultSchedulerName(process.platform)} was kept.`);
    expect(output).not.toMatch(/OS job .+ was removed/);
  });

  it("keeps another home's sync job even when the settings file names it, and says whose it is", async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const { scheduler, unregister } = jobRunning(CLI_ARGS);
      const theirs = { ...asCommand(CLI_ARGS)!, env: { CODEMIE_HOME: '/homes/b/.codemie' } };
      const { deps, printed } = makeDeps({
        loadSettings: async () => SETTINGS,
        schedulerFor: () => ({ ...scheduler, command: async () => theirs })
      });

      expect(await runUninstall(deps)).toBe(0);

      expect(unregister).not.toHaveBeenCalled();
      expect(printed).toContain(
        `Kept existing task "${defaultSchedulerName(process.platform)}": it is the sync job of another CodeMie home.`
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a readable foreign job even when the settings file names it', async () => {
    const { scheduler, unregister } = jobRunning(FOREIGN_ARGS);
    const { deps, printed } = makeDeps({ loadSettings: async () => SETTINGS, schedulerFor: () => scheduler });

    expect(await runUninstall(deps)).toBe(0);
    expect(unregister).not.toHaveBeenCalled();
    expect(printed.join('\n')).toMatch(/kept.*not a CodeMie/i);
  });

  it('removes an unreadable job when the settings file names it', async () => {
    const { scheduler, unregister } = jobRunning(null);
    const { deps } = makeDeps({ loadSettings: async () => SETTINGS, schedulerFor: () => scheduler });

    expect(await runUninstall(deps)).toBe(0);
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('keeps an unreadable job when no settings file names it, with the manual removal hint', async () => {
    const { scheduler, unregister } = jobRunning(null);
    const harness = makeDeps({ loadSettings: async () => null, schedulerFor: () => scheduler });

    expect(await runUninstall(harness.deps)).toBe(0);

    expect(unregister).not.toHaveBeenCalled();
    const output = harness.printed.join('\n');
    expect(output).toMatch(/could not read what it runs/i);
    expect(output).toContain(manualRemoveCommand(defaultSchedulerName(process.platform), process.platform));
  });

  it('does not say "nothing to remove" when a foreign job was kept', async () => {
    const { scheduler } = jobRunning(FOREIGN_ARGS);
    const { deps, printed } = makeDeps({
      loadSettings: async () => null,
      schedulerFor: () => scheduler,
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
    });

    expect(await runUninstall(deps)).toBe(0);
    expect(printed.join('\n')).not.toMatch(/nothing to remove/i);
  });
});

describe('runUninstall', () => {
  it('calls unregister, deleteSettings and removeWorkingCopy, and exits 0', async () => {
    const { deps, unregister, deleteSettings, removeWorkingCopy } = makeDeps();

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleteSettings).toHaveBeenCalledTimes(1);
    expect(removeWorkingCopy).toHaveBeenCalledTimes(1);
  });

  it('reports the working copy removal when it existed', async () => {
    const { deps, printed } = makeDeps({
      removeWorkingCopy: vi.fn(async () => true),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).toMatch(/local git working copy was removed/i);
  });

  it('does not report a working copy removal when none existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(true),
      removeWorkingCopy: vi.fn(async () => false),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).not.toMatch(/local git working copy was removed/i);
  });

  it('prints "nothing to remove" and exits 0 when the job, settings and working copy were all absent', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(false),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).toMatch(/nothing to remove/i);
  });

  it('reports removal (not "nothing to remove") when only the OS job existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(true),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).not.toMatch(/nothing to remove/i);
  });

  it('reports removal (not "nothing to remove") when only the settings existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(false),
      deleteSettings: vi.fn(async () => true),
      removeWorkingCopy: vi.fn(async () => false),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).not.toMatch(/nothing to remove/i);
  });

  it('reports removal (not "nothing to remove") when only the working copy existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(false),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => true),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).not.toMatch(/nothing to remove/i);
  });

  it('does not claim an OS task was kept when none existed (only the settings were removed)', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => ({ taskName: 'Mine' }) as SyncSettings,
      schedulerFor: () => schedulerReturning(false),
      deleteSettings: vi.fn(async () => true),
      removeWorkingCopy: vi.fn(async () => false),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toMatch(/The sync settings were removed\./);
    expect(output).not.toMatch(/OS task .+ was kept/);
    expect(output).not.toMatch(/OS job .+ was removed/);
  });

  it('does not claim settings were removed when only the OS job existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(true),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
    });

    await runUninstall(deps);

    const output = printed.join('\n');
    expect(output).toContain(`The OS job ${defaultSchedulerName(process.platform)} was removed.`);
    expect(output).not.toMatch(/settings were removed/);
  });

  it('prints no removal line for the OS job or settings when only the working copy existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(false),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => true),
    });

    await runUninstall(deps);

    const output = printed.join('\n');
    expect(output).toMatch(/local git working copy was removed/);
    expect(output).not.toMatch(/OS job .+ was removed|OS task|settings were removed/);
  });

  it('keeps both last-sent markers and the run log (never calls anything related to them)', async () => {
    const { deps, printed } = makeDeps();

    // UninstallDeps has no marker/log fields at all — this is a type-level guarantee as
    // much as a runtime one, asserted here by exhaustively listing the deps surface.
    expect(Object.keys(deps).sort()).toEqual([
      'deleteSettings',
      'loadSettings',
      'print',
      'readSettingsRaw',
      'removeWorkingCopy',
      'schedulerFor',
      'writeNameOnlySettings',
    ]);

    await runUninstall(deps);

    expect(printed.join('\n')).toMatch(/last-sent markers/i);
    expect(printed.join('\n')).toMatch(/run log/i);
  });

  it('prints a redacted failure message and exits 1 when deleteSettings throws', async () => {
    const { deps, printed } = makeDeps({
      deleteSettings: vi.fn(async () => {
        throw new Error('EACCES: permission denied, sig=SUPERSECRET123');
      }),
    });

    const code = await runUninstall(deps);

    expect(code).toBe(1);
    expect(printed.join('\n')).not.toContain('SUPERSECRET123');
  });
});

describe('runUninstall — lost settings, the teardown', () => {
  const job = (name: string, env: Record<string, string>) => ({
    name,
    command: { node: '/n', entry: '/e/codemie.js', args: ['analytics', 'sync', 'run', '--scheduled'], env },
  });

  it('settings that are missing: the sync jobs of this home found by their command are removed, another home\'s are not', async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const asked: string[] = [];
      const { deps } = makeDeps({
        schedulerFor: (name: string) => {
          asked.push(name);
          return schedulerReturning(true);
        },
        findSyncJobs: async () => [job('mine', { CODEMIE_HOME: '/homes/a/.codemie' }), job('theirs', { CODEMIE_HOME: '/homes/b/.codemie' })],
      });

      expect(await runUninstall(deps)).toBe(0);
      expect(asked).toContain('mine');
      expect(asked).not.toContain('theirs');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a found job that cannot be removed: the header names it with the OS\'s reason, the file keeps its name, exit 1', async () => {
    vi.stubEnv('CODEMIE_HOME', '');
    try {
      const { deps, printed, writeNameOnlySettings, deleteSettings } = makeDeps({
        schedulerFor: (name: string) => ({
          ...schedulerReturning(false),
          unregister: async () => ({ removed: false, reason: '5: Input/output error', command: 'launchctl' }),
          exists: async () => (name === 'stuck' ? 'present' : 'absent'),
        }),
        deleteSettings: vi.fn(async () => false),
        findSyncJobs: async () => [job('stuck', {})],
        removeWorkingCopy: vi.fn(async () => false),
      });

      expect(await runUninstall(deps)).toBe(1);
      expect(printed).toEqual([
        'Analytics sync uninstalled, but the OS job stuck could not be removed.',
        '  launchctl: 5: Input/output error',
        "  The sync settings file keeps the job's name, so running the uninstall again finds it.",
        '  The last-sent markers (webhook and git) and the run log were kept.',
      ]);
      expect(writeNameOnlySettings).toHaveBeenCalledWith('stuck', ['stuck']);
      expect(deleteSettings).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('no settings and a search that finds nothing: the platform\'s default name is unregistered', async () => {
    const removed: string[] = [];
    const { deps, printed } = makeDeps({
      schedulerFor: (name: string) => ({ ...schedulerReturning(true), unregister: async () => { removed.push(name); return { removed: true }; } }),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
      findSyncJobs: async () => [],
    });

    expect(await runUninstall(deps)).toBe(0);
    expect(removed).toEqual([defaultSchedulerName(process.platform)]);
    expect(printed[0]).toBe('Analytics sync uninstalled.');
  });

  it('no settings and a default-named job whose command is another program\'s: not touched', async () => {
    const removed: string[] = [];
    const theirs: JobCommand = { node: '/usr/bin/python3', entry: '/opt/backup/run.py', args: ['--nightly'], env: {} };
    const { deps, printed } = makeDeps({
      schedulerFor: (name: string) => ({
        ...schedulerReturning(true),
        command: async () => theirs,
        unregister: async () => { removed.push(name); return { removed: true }; },
      }),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
      findSyncJobs: async () => [],
    });

    expect(await runUninstall(deps)).toBe(0);
    expect(removed).toEqual([]);
    expect(printed).toEqual(['Nothing to remove: analytics sync is not installed.']);
  });

  it('the teardown runs the removal once; one that took something away alone is no "Nothing to remove"', async () => {
    const teardown = vi.fn(async (removeInstall: () => Promise<void>) => {
      await removeInstall();
      return true;
    });
    const { deps, printed, unregister, deleteSettings } = makeDeps({
      teardown,
      removeWorkingCopy: vi.fn(async () => false),
    });
    unregister.mockResolvedValue({ removed: false });
    deleteSettings.mockResolvedValue(false);

    expect(await runUninstall(deps)).toBe(0);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(printed[0]).toBe('Analytics sync uninstalled.');
  });

  it('a teardown that fails before the removal: the job and the settings stay', async () => {
    const { deps, printed, unregister, deleteSettings } = makeDeps({
      teardown: async () => {
        throw new Error('Claude Code settings at /h/.claude/settings.json is not valid JSON and was not changed.');
      },
    });

    expect(await runUninstall(deps)).toBe(1);
    expect(unregister).not.toHaveBeenCalled();
    expect(deleteSettings).not.toHaveBeenCalled();
    expect(printed).toEqual(['Uninstall failed: Claude Code settings at /h/.claude/settings.json is not valid JSON and was not changed.']);
  });
});

describe('runUninstall — the summary names what was removed', () => {
  const DEFAULT = defaultSchedulerName(process.platform);
  const MARKERS = '  The last-sent markers (webhook and git) and the run log were kept.';
  const teamSettings = { format: 'json', includeExternal: 'include', at: '09:00', taskName: 'team-sync' } as unknown as SyncSettings;
  const foundJob = (name: string) => ({
    name,
    command: { node: '/n', entry: '/e/codemie.js', args: ['analytics', 'sync', 'run', '--scheduled'], env: {} },
  });

  const KEPT_LINE = "  The sync settings were removed; the file keeps the job's name, so running the uninstall again finds it.";
  const KEPT_FILE_LINE = "  The sync settings file keeps the job's name, so running the uninstall again finds it.";

  /** Schedulers by name: `unregister()` removed for `removable`, else not with the name's entry of `refusals`;
   * `exists()` from `presence` (else `absent`). */
  function schedulers(
    removable: string[],
    presence: Record<string, TaskPresence> = {},
    refusals: Record<string, Omit<UnregisterResult, 'removed'>> = {}
  ) {
    return (name: string): Scheduler => ({
      ...schedulerReturning(removable.includes(name)),
      ...(removable.includes(name) ? {} : { unregister: async () => ({ removed: false, ...refusals[name] }) }),
      exists: async () => presence[name] ?? 'absent',
    });
  }

  async function run(overrides: Partial<UninstallDeps>): Promise<{ code: number; printed: string[] } & Omit<ReturnType<typeof makeDeps>, 'printed' | 'deps'>> {
    vi.stubEnv('CODEMIE_HOME', '');
    try {
      const { deps, printed, ...rest } = makeDeps({ removeWorkingCopy: vi.fn(async () => false), ...overrides });
      return { code: await runUninstall(deps), printed, ...rest };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('the settings lost, one job found and removed, the settings deleted', async () => {
    const { code, printed } = await run({ schedulerFor: schedulers(['mine']), findSyncJobs: async () => [foundJob('mine')] });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  The OS job mine was removed.', '  The sync settings were removed.', MARKERS]);
  });

  it('the settings lost, no job found, the default name absent', async () => {
    const { code, printed } = await run({ schedulerFor: schedulers([]), findSyncJobs: async () => [] });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  No OS job of analytics sync was found.', '  The sync settings were removed.', MARKERS]);
  });

  it('the settings read, their job absent: no OS job named it was found', async () => {
    const { code, printed } = await run({ loadSettings: async () => teamSettings, schedulerFor: schedulers([]) });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  No OS job named team-sync was found.', '  The sync settings were removed.', MARKERS]);
  });

  it('the settings read, their job not removed and still present: the header names it with the OS\'s reason, the file keeps its name, exit 1', async () => {
    const { code, printed, writeNameOnlySettings, deleteSettings } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'present' }, { 'team-sync': { reason: '5: Input/output error\n', command: 'launchctl' } }),
    });

    expect(code).toBe(1);
    expect(printed).toEqual(['Analytics sync uninstalled, but the OS job team-sync could not be removed.', '  launchctl: 5: Input/output error', KEPT_LINE, MARKERS]);
    expect(writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
    expect(deleteSettings).not.toHaveBeenCalled();
  });

  it('the settings read, their job not removed and its presence unknown: the line says it may still be registered, the file keeps its name, exit 0', async () => {
    const { code, printed, writeNameOnlySettings } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'unknown' }),
    });

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job team-sync could not be checked: it may still be registered.',
      KEPT_LINE,
      MARKERS,
    ]);
    expect(writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
  });

  it('a job of unknown presence and nothing else to remove: not "Nothing to remove"', async () => {
    const { code, printed, writeNameOnlySettings } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'unknown' }),
      deleteSettings: vi.fn(async () => false),
    });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  The OS job team-sync could not be checked: it may still be registered.', KEPT_LINE, MARKERS]);
    expect(writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
  });

  it('the settings lost, nothing found and the default name of unknown presence: nothing to remove', async () => {
    const { code, printed } = await run({
      findSyncJobs: async () => [],
      schedulerFor: schedulers([], { [defaultSchedulerName(process.platform)]: 'unknown' }),
      deleteSettings: vi.fn(async () => false),
    });

    expect(code).toBe(0);
    expect(printed).toEqual(['Nothing to remove: analytics sync is not installed.']);
  });

  it('the settings lost, the default name of unknown presence and the working copy removed: no line about a job', async () => {
    const { code, printed } = await run({
      findSyncJobs: async () => [],
      schedulerFor: schedulers([], { [defaultSchedulerName(process.platform)]: 'unknown' }),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => true),
    });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  The local git working copy was removed.', MARKERS]);
  });

  it('a job removed and no settings file to delete: the job line, no settings line', async () => {
    const { printed } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers(['team-sync']),
      deleteSettings: vi.fn(async () => false),
    });

    expect(printed).toEqual(['Analytics sync uninstalled.', '  The OS job team-sync was removed.', MARKERS]);
  });

  it('the working copy alone removed', async () => {
    const { printed } = await run({
      schedulerFor: schedulers([]),
      findSyncJobs: async () => [],
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => true),
    });

    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  No OS job of analytics sync was found.',
      '  The local git working copy was removed.',
      MARKERS,
    ]);
  });

  it('two found jobs removed: two job lines in the order found', async () => {
    const { printed } = await run({
      schedulerFor: schedulers(['first', 'second']),
      findSyncJobs: async () => [foundJob('first'), foundJob('second')],
      deleteSettings: vi.fn(async () => false),
    });

    expect(printed).toEqual(['Analytics sync uninstalled.', '  The OS job first was removed.', '  The OS job second was removed.', MARKERS]);
  });

  it('two found jobs, one stays: the header names it, its reason, the other\'s line, the kept name, exit 1', async () => {
    const { code, printed, writeNameOnlySettings } = await run({
      schedulerFor: schedulers(['gone'], { stuck: 'present' }, { stuck: { reason: 'Boot-out failed: 5: Input/output error', command: 'launchctl' } }),
      findSyncJobs: async () => [foundJob('gone'), foundJob('stuck')],
      deleteSettings: vi.fn(async () => false),
    });

    expect(code).toBe(1);
    expect(printed).toEqual([
      'Analytics sync uninstalled, but the OS job stuck could not be removed.',
      '  launchctl: Boot-out failed: 5: Input/output error',
      '  The OS job gone was removed.',
      KEPT_FILE_LINE,
      MARKERS,
    ]);
    expect(writeNameOnlySettings).toHaveBeenCalledWith('stuck', ['stuck']);
  });

  it('a second uninstall right after the first: nothing to remove', async () => {
    const registered = new Set(['mine', DEFAULT]);
    let settingsFile = true;
    const deps: Partial<UninstallDeps> = {
      schedulerFor: (name: string) => ({
        ...schedulerReturning(false),
        unregister: async () => ({ removed: registered.delete(name) }),
        exists: async () => (registered.has(name) ? 'present' : 'absent'),
        command: async () => asCommand(CLI_ARGS),
      }),
      findSyncJobs: async () => [...registered].filter((name) => name === 'mine').map(foundJob),
      deleteSettings: vi.fn(async () => {
        const existed = settingsFile;
        settingsFile = false;
        return existed;
      }),
    };

    expect((await run(deps)).code).toBe(0);
    const second = await run(deps);

    expect(second.code).toBe(0);
    expect(second.printed).toEqual(['Nothing to remove: analytics sync is not installed.']);
  });
});

describe('runUninstall — the job names kept for a retry', () => {
  const DEFAULT = defaultSchedulerName(process.platform);
  const MARKERS = '  The last-sent markers (webhook and git) and the run log were kept.';
  const KEPT_FILE_LINE = "  The sync settings file keeps the job's name, so running the uninstall again finds it.";
  const teamSettings = { format: 'json', includeExternal: 'include', at: '09:00', taskName: 'team-sync' } as unknown as SyncSettings;
  const syncJob = (name: string, env: Record<string, string> = {}) => ({
    name,
    command: { node: '/n', entry: '/e/codemie.js', args: ['analytics', 'sync', 'run', '--scheduled'], env },
  });

  /** A settings file the deps read, write as the job names alone, and delete. */
  function settingsFile(initial: string | null) {
    let raw = initial;
    return {
      get raw() {
        return raw;
      },
      readSettingsRaw: async () => raw,
      writeNameOnlySettings: vi.fn(async (taskName: string, taskNames: string[]) => {
        raw = JSON.stringify({ taskName, taskNames });
      }),
      deleteSettings: vi.fn(async () => {
        const existed = raw !== null;
        raw = null;
        return existed;
      }),
    };
  }

  /** A scheduler per name: `unregister()` answers the next of `answers[name]` (else not removed), `exists()` and
   * `command()` from the maps. */
  function schedulersBy(
    answers: Record<string, UnregisterResult[]>,
    presence: Record<string, TaskPresence> = {},
    commands: Record<string, JobCommand> = {},
    asked: string[] = []
  ) {
    return (name: string): Scheduler => ({
      ...schedulerReturning(false),
      unregister: async () => {
        asked.push(name);
        return answers[name]?.shift() ?? { removed: false };
      },
      exists: async () => presence[name] ?? 'absent',
      command: async () => commands[name] ?? null,
    });
  }

  async function withHome<T>(work: () => Promise<T>): Promise<T> {
    vi.stubEnv('CODEMIE_HOME', '');
    try {
      return await work();
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('a retry after a refused removal of a --task-name job with the settings lost finds it by the kept name', async () => {
    const file = settingsFile(null);
    const answers = { 'team-sync': [{ removed: false, reason: '5: Input/output error', command: 'launchctl' }, { removed: true }] };
    const presence: Record<string, TaskPresence> = { 'team-sync': 'present' };
    let searchFinds = [syncJob('team-sync')];
    const deps = (printed: string[]): UninstallDeps => ({
      loadSettings: async () => null,
      schedulerFor: schedulersBy(answers, presence),
      readSettingsRaw: file.readSettingsRaw,
      writeNameOnlySettings: file.writeNameOnlySettings,
      deleteSettings: file.deleteSettings,
      removeWorkingCopy: async () => false,
      findSyncJobs: async () => searchFinds,
      print: (line) => printed.push(line),
    });

    const first: string[] = [];
    expect(await withHome(() => runUninstall(deps(first)))).toBe(1);
    expect(file.writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
    expect(first).toContain(KEPT_FILE_LINE);

    searchFinds = [];
    const second: string[] = [];
    expect(await withHome(() => runUninstall(deps(second)))).toBe(0);
    expect(second).toEqual(['Analytics sync uninstalled.', '  The OS job team-sync was removed.', '  The sync settings were removed.', MARKERS]);
    expect(file.raw).toBeNull();
  });

  it('a retry whose kept name answers unknown: the unchecked line, the file written again, exit 0', async () => {
    const file = settingsFile(JSON.stringify({ taskName: 'team-sync', taskNames: ['team-sync'] }));
    const printed: string[] = [];

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { 'team-sync': 'unknown' }),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job team-sync could not be checked: it may still be registered.',
      KEPT_FILE_LINE,
      MARKERS,
    ]);
    expect(file.writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
    expect(file.deleteSettings).not.toHaveBeenCalled();
  });

  it('a kept name equal to the default name of unknown presence: the unchecked line, the file written again, no fallback line', async () => {
    const file = settingsFile(JSON.stringify({ taskName: DEFAULT, taskNames: [DEFAULT] }));
    const asked: string[] = [];
    const printed: string[] = [];

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { [DEFAULT]: 'unknown' }, {}, asked),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(0);
    expect(asked).toEqual([DEFAULT]);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      `  The OS job ${DEFAULT} could not be checked: it may still be registered.`,
      KEPT_FILE_LINE,
      MARKERS,
    ]);
    expect(file.writeNameOnlySettings).toHaveBeenCalledWith(DEFAULT, [DEFAULT]);
  });

  it('a kept name under which another home\'s sync job stands: not unregistered, not written back', async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const file = settingsFile(JSON.stringify({ taskName: 'theirs', taskNames: ['theirs'] }));
      const asked: string[] = [];
      const printed: string[] = [];

      const code = await runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { theirs: 'present' }, { theirs: syncJob('theirs', { CODEMIE_HOME: '/homes/b/.codemie' }).command }, asked),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [],
        print: (line) => printed.push(line),
      });

      expect(code).toBe(0);
      expect(asked).not.toContain('theirs');
      expect(file.writeNameOnlySettings).not.toHaveBeenCalled();
      expect(file.deleteSettings).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a reason holding a secret-shaped token and several lines: its first non-empty line, redacted', async () => {
    const printed: string[] = [];
    const file = settingsFile(null);

    await withHome(() =>
      runUninstall({
        loadSettings: async () => teamSettings,
        schedulerFor: schedulersBy(
          { 'team-sync': [{ removed: false, reason: '\n  denied for https://user:tok123@hooks.example.invalid/x?sig=SUPERSECRET123\nsecond line', command: 'schtasks' }] },
          { 'team-sync': 'present' }
        ),
        ...file,
        removeWorkingCopy: async () => false,
        print: (line) => printed.push(line),
      })
    );

    expect(printed[1]).toBe('  schtasks: denied for https://***@hooks.example.invalid/x?sig=REDACTED');
    expect(printed.join('\n')).not.toContain('second line');
    expect(printed.join('\n')).not.toContain('SUPERSECRET123');
  });

  it('a writer that throws: the settings deleted, the line naming why the name was not kept, exit 1', async () => {
    const printed: string[] = [];
    const deleteSettings = vi.fn(async () => true);

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => teamSettings,
        schedulerFor: schedulersBy({ 'team-sync': [{ removed: false, reason: 'boom', command: 'launchctl' }] }, { 'team-sync': 'present' }),
        readSettingsRaw: async () => null,
        writeNameOnlySettings: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
        deleteSettings,
        removeWorkingCopy: async () => false,
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(1);
    expect(deleteSettings).toHaveBeenCalledTimes(1);
    expect(printed).toEqual([
      'Analytics sync uninstalled, but the OS job team-sync could not be removed.',
      '  launchctl: boom',
      "  The job's name could not be kept for a retry (ENOSPC: no space left on device); the sync settings were removed.",
      MARKERS,
    ]);
  });

  it('a found job not removed whose presence is unknown: the unchecked line, its reason, the file keeps its name, exit 0', async () => {
    const printed: string[] = [];
    const file = settingsFile(null);

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy(
          { found: [{ removed: false, reason: 'Operation not permitted', command: 'launchctl' }] },
          { found: 'unknown' }
        ),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('found')],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job found could not be checked: it may still be registered.',
      '  launchctl: Operation not permitted',
      KEPT_FILE_LINE,
      MARKERS,
    ]);
    expect(JSON.parse(file.raw ?? '')).toEqual({ taskName: 'found', taskNames: ['found'] });
  });

  it('a found job not removed that is gone: the removed line for it, the settings deleted, exit 0', async () => {
    const printed: string[] = [];
    const file = settingsFile(JSON.stringify({ taskName: 'found', taskNames: ['found'] }));

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({ found: [{ removed: false, reason: 'No such process', command: 'launchctl' }] }),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('found')],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job found was removed.',
      '  The sync settings were removed.',
      MARKERS,
    ]);
    expect(file.writeNameOnlySettings).not.toHaveBeenCalled();
    expect(file.raw).toBeNull();
  });

  it('one job left and one unchecked: the file keeps both names, the left one first, exit 1', async () => {
    const printed: string[] = [];
    const file = settingsFile(null);

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { unsure: 'unknown', stuck: 'present' }),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('unsure'), syncJob('stuck')],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(1);
    expect(file.writeNameOnlySettings).toHaveBeenCalledWith('stuck', ['stuck', 'unsure']);
    expect(printed).toEqual([
      'Analytics sync uninstalled, but the OS job stuck could not be removed.',
      '  The OS job unsure could not be checked: it may still be registered.',
      "  The sync settings file keeps the jobs' names, so running the uninstall again finds them.",
      MARKERS,
    ]);
  });

  it('a writer that throws and no settings file to delete: the line naming why the name was not kept, exit 1', async () => {
    const printed: string[] = [];

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => teamSettings,
        schedulerFor: schedulersBy({ 'team-sync': [{ removed: false, reason: 'boom', command: 'launchctl' }] }, { 'team-sync': 'present' }),
        readSettingsRaw: async () => null,
        writeNameOnlySettings: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
        deleteSettings: async () => false,
        removeWorkingCopy: async () => false,
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(1);
    expect(printed).toEqual([
      'Analytics sync uninstalled, but the OS job team-sync could not be removed.',
      '  launchctl: boom',
      "  The job's name could not be kept for a retry (ENOSPC: no space left on device).",
      MARKERS,
    ]);
  });

  it('two names to keep and a writer that throws: the line names the jobs\' names, the settings deleted, exit 1', async () => {
    const printed: string[] = [];

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { one: 'present', two: 'present' }),
        readSettingsRaw: async () => null,
        writeNameOnlySettings: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
        deleteSettings: async () => true,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('one'), syncJob('two')],
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(1);
    expect(printed).toEqual([
      'Analytics sync uninstalled, but the OS job one, two could not be removed.',
      "  The jobs' names could not be kept for a retry (ENOSPC: no space left on device); the sync settings were removed.",
      MARKERS,
    ]);
  });

  it('a refusal without a command prints its reason alone; one with a command names it', async () => {
    const KEPT_LINE = "  The sync settings were removed; the file keeps the job's name, so running the uninstall again finds it.";
    const uninstall = async (refusal: UnregisterResult): Promise<{ code: number; printed: string[] }> => {
      const printed: string[] = [];
      const code = await withHome(() =>
        runUninstall({
          loadSettings: async () => teamSettings,
          schedulerFor: schedulersBy({ 'team-sync': [refusal] }, { 'team-sync': 'present' }),
          ...settingsFile(null),
          removeWorkingCopy: async () => false,
          print: (line) => printed.push(line),
        })
      );
      return { code, printed };
    };

    expect(await uninstall({ removed: false, reason: "EACCES: permission denied, unlink '/x.plist'" })).toEqual({
      code: 1,
      printed: [
        'Analytics sync uninstalled, but the OS job team-sync could not be removed.',
        "  EACCES: permission denied, unlink '/x.plist'",
        KEPT_LINE,
        MARKERS,
      ],
    });
    expect((await uninstall({ removed: false, reason: 'exited with code 1', command: 'launchctl' })).printed[1]).toBe(
      '  launchctl: exited with code 1'
    );
  });

  it('a writer and a deletion that both throw: the teardown stops before the records, the line naming the settings left, exit 1', async () => {
    const printed: string[] = [];
    const records = vi.fn();
    let teardownSaw: unknown;

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => teamSettings,
        schedulerFor: schedulersBy({ 'team-sync': [{ removed: false, reason: 'boom', command: 'launchctl' }] }, { 'team-sync': 'present' }),
        readSettingsRaw: async () => null,
        writeNameOnlySettings: async () => {
          throw new Error('EACCES: write');
        },
        deleteSettings: async () => {
          throw new Error('EACCES: unlink');
        },
        removeWorkingCopy: async () => false,
        teardown: async (removeInstall) => {
          try {
            await removeInstall();
          } catch (err) {
            teardownSaw = err;
            throw err;
          }
          records();
          return true;
        },
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(1);
    expect(teardownSaw).toEqual(new Error('EACCES: unlink'));
    expect(records).not.toHaveBeenCalled();
    expect(printed).toEqual([
      'Uninstall failed, and the OS job team-sync could not be removed.',
      '  launchctl: boom',
      '  The sync settings could not be removed (EACCES: unlink); the job keeps running with them until it is removed.',
      MARKERS,
    ]);
  });

  it('two custom-named jobs left with the settings lost: a reason line each, both kept, a retry tries both', async () => {
    const file = settingsFile(null);
    const asked: string[] = [];
    const refusal = (reason: string): UnregisterResult => ({ removed: false, reason, command: 'launchctl' });
    const answers = { one: [refusal('first refused'), { removed: true }], two: [refusal('second refused'), { removed: true }] };
    let searchFinds = [syncJob('one'), syncJob('two')];
    const run = async (printed: string[]): Promise<number> =>
      withHome(() =>
        runUninstall({
          loadSettings: async () => null,
          schedulerFor: schedulersBy(answers, { one: 'present', two: 'present' }, {}, asked),
          ...file,
          removeWorkingCopy: async () => false,
          findSyncJobs: async () => searchFinds,
          print: (line) => printed.push(line),
        })
      );

    const first: string[] = [];
    expect(await run(first)).toBe(1);
    expect(first).toEqual([
      'Analytics sync uninstalled, but the OS job one, two could not be removed.',
      '  launchctl: first refused',
      '  launchctl: second refused',
      "  The sync settings file keeps the jobs' names, so running the uninstall again finds them.",
      MARKERS,
    ]);
    expect(JSON.parse(file.raw ?? '')).toEqual({ taskName: 'one', taskNames: ['one', 'two'] });

    searchFinds = [];
    asked.length = 0;
    const second: string[] = [];
    expect(await run(second)).toBe(0);
    expect(asked).toEqual(['one', 'two', DEFAULT]);
    expect(second).toEqual(['Analytics sync uninstalled.', '  The OS job one was removed.', '  The OS job two was removed.', '  The sync settings were removed.', MARKERS]);
  });

  it('a default-named and a custom-named job left: the custom name is the taskName', async () => {
    const file = settingsFile(null);

    await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, { [DEFAULT]: 'present', custom: 'present' }),
        ...file,
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob(DEFAULT), syncJob('custom')],
        print: () => undefined,
      })
    );

    expect(file.writeNameOnlySettings).toHaveBeenCalledWith('custom', [DEFAULT, 'custom']);
  });

  it('a raw file whose taskName the validator refuses: only the search and the default name are tried', async () => {
    const asked: string[] = [];

    await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, {}, {}, asked),
        ...settingsFile(JSON.stringify({ taskName: '../evil' })),
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('found')],
        print: () => undefined,
      })
    );

    expect(asked).toEqual(['found', DEFAULT]);
  });

  it('a raw file that loads as null and holds more than the names: its taskName is not tried as a kept name', async () => {
    const asked: string[] = [];

    await withHome(() =>
      runUninstall({
        loadSettings: async () => null,
        schedulerFor: schedulersBy({}, {}, {}, asked),
        ...settingsFile(JSON.stringify({ taskName: 'team-sync', webhookUrl: '' })),
        removeWorkingCopy: async () => false,
        findSyncJobs: async () => [syncJob('found')],
        print: () => undefined,
      })
    );

    expect(asked).toEqual(['found', DEFAULT]);
  });

  it('Linux with no user bus: the unchecked line, its reason under it, the file keeps the name, exit 0', async () => {
    const printed: string[] = [];
    const file = settingsFile(null);

    const code = await withHome(() =>
      runUninstall({
        loadSettings: async () => teamSettings,
        schedulerFor: schedulersBy(
          { 'team-sync': [{ removed: false, reason: 'Failed to connect to bus: No medium found', command: 'systemctl' }] },
          { 'team-sync': 'unknown' }
        ),
        ...file,
        removeWorkingCopy: async () => false,
        print: (line) => printed.push(line),
      })
    );

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job team-sync could not be checked: it may still be registered.',
      '  systemctl: Failed to connect to bus: No medium found',
      "  The sync settings were removed; the file keeps the job's name, so running the uninstall again finds it.",
      MARKERS,
    ]);
    expect(file.writeNameOnlySettings).toHaveBeenCalledWith('team-sync', ['team-sync']);
  });
});
