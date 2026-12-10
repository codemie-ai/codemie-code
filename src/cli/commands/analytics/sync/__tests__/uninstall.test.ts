import { describe, expect, it, vi } from 'vitest';

import { runUninstall } from '../uninstall.js';
import type { UninstallDeps } from '../uninstall.js';
import { defaultSchedulerName, manualRemoveCommand, type JobCommand, type Scheduler, type TaskPresence } from '../scheduler/index.js';
import type { SyncSettings } from '../types.js';

function schedulerReturning(present: boolean): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => present,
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
  removeWorkingCopy: ReturnType<typeof vi.fn>;
}

function makeDeps(overrides: Partial<UninstallDeps> = {}): Harness {
  const printed: string[] = [];
  const unregister = vi.fn(async () => true);
  const deleteSettings = vi.fn(async () => true);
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
    removeWorkingCopy,
    print: (line: string): void => {
      printed.push(line);
    },
    ...overrides,
  };

  return { deps, printed, unregister, deleteSettings, removeWorkingCopy };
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
  const unregister = vi.fn(async () => true);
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
    expect(Object.keys(deps).sort()).toEqual(['deleteSettings', 'loadSettings', 'print', 'removeWorkingCopy', 'schedulerFor']);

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

  it('a found job that cannot be removed: the header names it, exit 1', async () => {
    vi.stubEnv('CODEMIE_HOME', '');
    try {
      const { deps, printed } = makeDeps({
        schedulerFor: () => schedulerReturning(false),
        deleteSettings: vi.fn(async () => false),
        findSyncJobs: async () => [job('stuck', {})],
      });

      expect(await runUninstall(deps)).toBe(1);
      expect(printed[0]).toBe('Analytics sync uninstalled, but the OS job stuck could not be removed.');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('no settings and a search that finds nothing: the platform\'s default name is unregistered', async () => {
    const removed: string[] = [];
    const { deps, printed } = makeDeps({
      schedulerFor: (name: string) => ({ ...schedulerReturning(true), unregister: async () => { removed.push(name); return true; } }),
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
        unregister: async () => { removed.push(name); return true; },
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
    unregister.mockResolvedValue(false);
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

  /** Schedulers by name: `unregister()` true for `removable`, `exists()` from `presence` (else `absent`). */
  function schedulers(removable: string[], presence: Record<string, TaskPresence> = {}) {
    return (name: string): Scheduler => ({
      ...schedulerReturning(removable.includes(name)),
      exists: async () => presence[name] ?? 'absent',
    });
  }

  async function run(overrides: Partial<UninstallDeps>): Promise<{ code: number; printed: string[] }> {
    vi.stubEnv('CODEMIE_HOME', '');
    try {
      const { deps, printed } = makeDeps({ removeWorkingCopy: vi.fn(async () => false), ...overrides });
      return { code: await runUninstall(deps), printed };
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

  it('the settings read, their job not removed and still present: the header names it, exit 1', async () => {
    const { code, printed } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'present' }),
    });

    expect(code).toBe(1);
    expect(printed).toEqual(['Analytics sync uninstalled, but the OS job team-sync could not be removed.', '  The sync settings were removed.', MARKERS]);
  });

  it('the settings read, their job not removed and its presence unknown: the line says it may still be registered, exit 0', async () => {
    const { code, printed } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'unknown' }),
    });

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync uninstalled.',
      '  The OS job team-sync could not be checked: it may still be registered.',
      '  The sync settings were removed.',
      MARKERS,
    ]);
  });

  it('a job of unknown presence and nothing else to remove: not "Nothing to remove"', async () => {
    const { code, printed } = await run({
      loadSettings: async () => teamSettings,
      schedulerFor: schedulers([], { 'team-sync': 'unknown' }),
      deleteSettings: vi.fn(async () => false),
    });

    expect(code).toBe(0);
    expect(printed).toEqual(['Analytics sync uninstalled.', '  The OS job team-sync could not be checked: it may still be registered.', MARKERS]);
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

  it('two found jobs, one stays: the header names it, the other has its line, exit 1', async () => {
    const { code, printed } = await run({
      schedulerFor: schedulers(['gone']),
      findSyncJobs: async () => [foundJob('gone'), foundJob('stuck')],
      deleteSettings: vi.fn(async () => false),
    });

    expect(code).toBe(1);
    expect(printed).toEqual(['Analytics sync uninstalled, but the OS job stuck could not be removed.', '  The OS job gone was removed.', MARKERS]);
  });

  it('a second uninstall right after the first: nothing to remove', async () => {
    const registered = new Set(['mine', DEFAULT]);
    let settingsFile = true;
    const deps: Partial<UninstallDeps> = {
      schedulerFor: (name: string) => ({
        ...schedulerReturning(false),
        unregister: async () => registered.delete(name),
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
