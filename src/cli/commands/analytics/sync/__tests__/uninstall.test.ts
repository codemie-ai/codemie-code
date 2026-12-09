import { describe, expect, it, vi } from 'vitest';

import { runUninstall } from '../uninstall.js';
import type { UninstallDeps } from '../uninstall.js';
import { defaultSchedulerName, manualRemoveCommand } from '../scheduler/index.js';
import type { Scheduler } from '../scheduler/index.js';
import type { SyncSettings } from '../types.js';

function schedulerReturning(present: boolean): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => present,
    query: async () => 'disabled',
    exists: async () => 'absent',
    readJobArgs: vi.fn(async () => null),
    saveDefinition: async () => null,
    restoreDefinition: async () => undefined,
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
      readJobArgs: async () => null,
      saveDefinition: async () => null,
      restoreDefinition: async () => undefined,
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
    readJobArgs: async () => args,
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
    expect(output).not.toMatch(/The OS job and the sync settings were removed/);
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
    expect(output).not.toMatch(/OS task was kept/);
    expect(output).not.toMatch(/OS job/);
  });

  it('does not claim settings were removed when only the OS job existed', async () => {
    const { deps, printed } = makeDeps({
      schedulerFor: () => schedulerReturning(true),
      deleteSettings: vi.fn(async () => false),
      removeWorkingCopy: vi.fn(async () => false),
    });

    await runUninstall(deps);

    const output = printed.join('\n');
    expect(output).toMatch(/The OS job was removed\./);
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
    expect(output).not.toMatch(/OS job|OS task|settings were removed/);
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
