import { describe, expect, it, vi } from 'vitest';

import { runUninstall } from '../uninstall.js';
import type { UninstallDeps } from '../uninstall.js';
import { defaultSchedulerName, type JobCommand, type Scheduler } from '../scheduler/index.js';

function schedulerReturning(present: boolean): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => present,
    query: async () => 'disabled',
    exists: async () => 'absent',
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
