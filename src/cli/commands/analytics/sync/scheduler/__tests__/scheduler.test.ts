import { basename, dirname, join } from 'path';
import { describe, expect, it, vi } from 'vitest';

import { SyncSchedulerRegisterError, SyncSchedulerUnsupportedError } from '@/utils/errors.js';
import type { ExecResult, exec as realExec } from '@/utils/exec.js';
import { getCodemiePath } from '@/utils/paths.js';

import { createScheduler, findSyncJobs, ownedKeptNames, type SchedulerDeps, type SchedulerFs } from '../index.js';
import {
  LAUNCHD_LABEL,
  SYSTEMD_UNIT_NAME,
  WINDOWS_TASK_NAME,
  launchdPlist,
  systemdUnits,
  taskSchedulerXml,
  type JobCommand
} from '../generators.js';

const CMD: JobCommand = {
  node: '/usr/local/bin/node',
  entry: '/home/dev/.codemie/bin/codemie.js',
  args: ['analytics', 'sync', 'run', '--scheduled'],
  env: {}
};

interface FakeCall {
  command: string;
  args: string[];
}

function fakeExec(responses: Array<ExecResult | Error>): { exec: typeof realExec; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const exec = (async (command: string, args: string[] = []) => {
    calls.push({ command, args });
    const response = responses[calls.length - 1] ?? { code: 0, stdout: '', stderr: '' };
    if (response instanceof Error) {
      throw response;
    }
    return response;
  }) as unknown as typeof realExec;
  return { exec, calls };
}

type FakeFs = SchedulerFs & {
  writes: { path: string; data: string | Buffer }[];
  removed: string[];
  mkdirs: string[];
};

/** `present` lists the files that exist: `rm` of anything else rejects with ENOENT, as the
 * real `fs.rm` does without `force`. `texts` are files that exist with their text; a text
 * file is read back by `readFile` and listed by `readdir` of its folder. */
function fakeFs(present: string[] = [], texts: Record<string, string> = {}): FakeFs {
  const writes: { path: string; data: string | Buffer }[] = [];
  const removed: string[] = [];
  const mkdirs: string[] = [];
  const existing = new Set([...present, ...Object.keys(texts)]);
  const contents = new Map(Object.entries(texts));
  const enoent = (path: string): Error => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    writes,
    removed,
    mkdirs,
    async mkdir(path: string) {
      mkdirs.push(path);
      return undefined;
    },
    async writeFile(path: string, data: string | Buffer) {
      writes.push({ path, data });
      existing.add(path);
      contents.set(path, data.toString());
    },
    async exists(path: string) {
      return existing.has(path);
    },
    async readFile(path: string) {
      const text = contents.get(path);
      if (text === undefined || !existing.has(path)) throw enoent(path);
      return text;
    },
    async readdir(path: string) {
      const names = [...existing].filter((file) => dirname(file) === path).map((file) => basename(file));
      if (names.length === 0) throw enoent(path);
      return names;
    },
    async rm(path: string) {
      if (!existing.has(path)) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      }
      existing.delete(path);
      removed.push(path);
    }
  };
}

function baseDeps(
  platform: NodeJS.Platform,
  exec: typeof realExec,
  fs: SchedulerFs
): SchedulerDeps {
  return {
    platform,
    exec,
    homedir: () => '/home/dev',
    uid: () => 501,
    username: () => 'dev',
    sleep: async () => undefined,
    fs
  };
}

const OK: ExecResult = { code: 0, stdout: '', stderr: '' };
const FAIL: ExecResult = { code: 1, stdout: '', stderr: 'boom' };

const PLIST_PATH = join('/home/dev', 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
const UNIT_DIR = join('/home/dev', '.config', 'systemd', 'user');
const SERVICE_PATH = join(UNIT_DIR, `${SYSTEMD_UNIT_NAME}.service`);
const TIMER_PATH = join(UNIT_DIR, `${SYSTEMD_UNIT_NAME}.timer`);

describe('preflight', () => {
  it('throws SyncSchedulerUnsupportedError for an unsupported platform, calling exec nothing', async () => {
    const { exec, calls } = fakeExec([]);
    const scheduler = createScheduler(baseDeps('freebsd' as NodeJS.Platform, exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.preflight()).rejects.toThrow(SyncSchedulerUnsupportedError);
    expect(calls).toHaveLength(0);
  });

  it('passes on darwin without calling exec', async () => {
    const { exec, calls } = fakeExec([]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.preflight()).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('passes on win32 without calling exec', async () => {
    const { exec, calls } = fakeExec([]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);

    await expect(scheduler.preflight()).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('on linux, checks systemctl --user and passes when it succeeds', async () => {
    const { exec, calls } = fakeExec([OK]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.preflight()).resolves.toBeUndefined();
    expect(calls).toEqual([{ command: 'systemctl', args: ['--user', 'show-environment'] }]);
  });

  it('on linux, fails when systemctl --user errors and calls nothing else', async () => {
    const { exec, calls } = fakeExec([FAIL]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.preflight()).rejects.toThrow(SyncSchedulerUnsupportedError);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ command: 'systemctl', args: ['--user', 'show-environment'] });
  });

  it('on linux, fails when systemctl --user is unreachable (exec rejects) and calls nothing else', async () => {
    const { exec, calls } = fakeExec([new Error('ENOENT')]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.preflight()).rejects.toThrow(SyncSchedulerUnsupportedError);
    expect(calls).toHaveLength(1);
  });
});

describe('register on darwin', () => {
  it('writes the plist then runs bootout before bootstrap', async () => {
    const { exec, calls } = fakeExec([FAIL, OK]); // bootout tolerates "not loaded" (non-zero)
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), LAUNCHD_LABEL);

    const result = await scheduler.register(CMD, '07:05');

    expect(result).toEqual({});
    const plistPath = join('/home/dev', 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    expect(fs.writes.map((w) => w.path)).toContain(plistPath);

    expect(calls).toEqual([
      { command: 'launchctl', args: ['bootout', `gui/501/${LAUNCHD_LABEL}`] },
      { command: 'launchctl', args: ['bootstrap', 'gui/501', plistPath] }
    ]);
  });

  it('throws SyncSchedulerRegisterError when bootstrap fails twice', async () => {
    const { exec, calls } = fakeExec([FAIL, FAIL, FAIL]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.register(CMD, '07:05')).rejects.toThrow(SyncSchedulerRegisterError);
    expect(calls.filter((c) => c.args[0] === 'bootstrap')).toHaveLength(2);
  });

  it('retries bootstrap once after the asynchronous bootout (error 5) and succeeds', async () => {
    const busy: ExecResult = { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
    const { exec, calls } = fakeExec([OK, busy, OK]);
    const sleeps: number[] = [];
    const deps = { ...baseDeps('darwin', exec, fakeFs()), sleep: async (ms: number) => void sleeps.push(ms) };
    const scheduler = createScheduler(deps, LAUNCHD_LABEL);

    await expect(scheduler.register(CMD, '07:05')).resolves.toEqual({});
    expect(calls.filter((c) => c.args[0] === 'bootstrap')).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it('points launchd stdout/stderr at its own log, not the run log, and creates the logs dir', async () => {
    const { exec } = fakeExec([OK, OK]);
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), LAUNCHD_LABEL);

    await scheduler.register(CMD, '07:05');

    const plist = String(fs.writes.find((w) => w.path === PLIST_PATH)?.data);
    const launchdLog = getCodemiePath('logs', 'analytics-sync.launchd.log');
    expect(plist).toContain(`<string>${launchdLog}</string>`);
    expect(plist).not.toContain(`<string>${getCodemiePath('logs', 'analytics-sync.log')}</string>`);
    expect(fs.mkdirs).toContain(getCodemiePath('logs'));
  });
});

describe('register on linux', () => {
  it('writes service+timer, then daemon-reload, enable --now, loginctl enable-linger', async () => {
    const { exec, calls } = fakeExec([OK, OK, OK]);
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('linux', exec, fs), SYSTEMD_UNIT_NAME);

    const result = await scheduler.register(CMD, '07:05');

    expect(result).toEqual({});
    const unitDir = join('/home/dev', '.config', 'systemd', 'user');
    expect(fs.writes.map((w) => w.path)).toEqual(
      expect.arrayContaining([
        join(unitDir, `${SYSTEMD_UNIT_NAME}.service`),
        join(unitDir, `${SYSTEMD_UNIT_NAME}.timer`)
      ])
    );

    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', `${SYSTEMD_UNIT_NAME}.timer`] },
      { command: 'loginctl', args: ['enable-linger', 'dev'] }
    ]);
  });

  it('returns a lingerWarning (not a throw) when loginctl enable-linger fails', async () => {
    const { exec } = fakeExec([OK, OK, FAIL]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    const result = await scheduler.register(CMD, '07:05');

    expect(result.lingerWarning).toBeDefined();
  });

  it('returns a lingerWarning when loginctl enable-linger rejects outright', async () => {
    const { exec } = fakeExec([OK, OK, new Error('loginctl not found')]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    const result = await scheduler.register(CMD, '07:05');

    expect(result.lingerWarning).toBeDefined();
  });

  it('throws SyncSchedulerRegisterError when daemon-reload fails, without calling enable --now', async () => {
    const { exec, calls } = fakeExec([FAIL]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.register(CMD, '07:05')).rejects.toThrow(SyncSchedulerRegisterError);
    expect(calls).toHaveLength(1);
  });

  it('throws SyncSchedulerRegisterError when enable --now fails', async () => {
    const { exec } = fakeExec([OK, FAIL]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.register(CMD, '07:05')).rejects.toThrow(SyncSchedulerRegisterError);
  });
});

describe('register on win32', () => {
  it('writes the task XML as a Buffer, then runs /Delete /F before /Create /XML', async () => {
    const { exec, calls } = fakeExec([FAIL, OK]); // delete tolerates "task not found"
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('win32', exec, fs), WINDOWS_TASK_NAME);

    const result = await scheduler.register(CMD, '07:05');

    expect(result).toEqual({});
    expect(fs.writes).toHaveLength(1);
    expect(Buffer.isBuffer(fs.writes[0].data)).toBe(true);

    expect(calls[0]).toEqual({ command: 'schtasks', args: ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME] });
    expect(calls[1].command).toBe('schtasks');
    expect(calls[1].args[0]).toBe('/Create');
    expect(calls[1].args).toContain('/XML');
    expect(calls[1].args).toContain(WINDOWS_TASK_NAME);
  });

  it('throws SyncSchedulerRegisterError when /Create /XML fails', async () => {
    const { exec } = fakeExec([FAIL, FAIL]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);

    await expect(scheduler.register(CMD, '07:05')).rejects.toThrow(SyncSchedulerRegisterError);
  });
});

describe('query', () => {
  it('darwin: maps a successful launchctl print to enabled', async () => {
    const { exec } = fakeExec([OK]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);
    await expect(scheduler.query()).resolves.toBe('enabled');
  });

  it('darwin: maps a not-listed job (print rejects) to disabled', async () => {
    const { exec } = fakeExec([new Error('Could not find service')]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('linux: maps is-enabled stdout "enabled" to enabled', async () => {
    const { exec } = fakeExec([{ code: 0, stdout: 'enabled', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('enabled');
  });

  it('linux: maps is-enabled stdout "disabled" to disabled', async () => {
    const { exec } = fakeExec([{ code: 1, stdout: 'disabled', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('linux: a systemctl that throws (no user bus) is unchecked, not disabled', async () => {
    const { exec } = fakeExec([new Error('Failed to connect to bus: No medium found')]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('unchecked');
  });

  it('linux: is-enabled failing with a bus error and no state is unchecked', async () => {
    const { exec } = fakeExec([{ code: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('unchecked');
  });

  it('linux: is-enabled saying the unit file is not found is disabled', async () => {
    const { exec } = fakeExec([{ code: 1, stdout: '', stderr: 'Failed to get unit file state: No such file or directory' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('a query that times out is unchecked on every platform', async () => {
    for (const [platform, name] of [['darwin', LAUNCHD_LABEL], ['linux', SYSTEMD_UNIT_NAME], ['win32', WINDOWS_TASK_NAME]] as const) {
      const { exec } = fakeExec([new Error('Command timed out after 3000ms')]);
      await expect(createScheduler(baseDeps(platform, exec, fakeFs()), name).query()).resolves.toBe('unchecked');
    }
  });

  it('a query given a bound passes it to the OS call on every platform', async () => {
    for (const [platform, name] of [['darwin', LAUNCHD_LABEL], ['linux', SYSTEMD_UNIT_NAME], ['win32', WINDOWS_TASK_NAME]] as const) {
      const seen: unknown[] = [];
      const exec = (async (_c: string, _a: string[], options?: unknown) => { seen.push(options); return { code: 0, stdout: 'enabled', stderr: '' }; }) as never;
      await createScheduler(baseDeps(platform, exec, fakeFs()), name).query(3000);
      expect(seen[0]).toMatchObject({ timeout: 3000, closeStdin: true });
    }
  });

  it('a query without a bound runs the OS call unbounded on every platform (the reinstall path)', async () => {
    for (const [platform, name] of [['darwin', LAUNCHD_LABEL], ['linux', SYSTEMD_UNIT_NAME], ['win32', WINDOWS_TASK_NAME]] as const) {
      const seen: unknown[] = [];
      const exec = (async (_c: string, _a: string[], options?: unknown) => { seen.push(options); return { code: 0, stdout: 'enabled', stderr: '' }; }) as never;
      await expect(createScheduler(baseDeps(platform, exec, fakeFs()), name).query()).resolves.toBe('enabled');
      expect(seen[0]).toBeUndefined();
    }
  });

  it('linux: is-enabled printing "not-found" (newer systemd) is disabled, not unchecked', async () => {
    const { exec } = fakeExec([{ code: 4, stdout: 'not-found\n', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('linux: "not-found" on stdout counts even beside other stderr text', async () => {
    const { exec } = fakeExec([{ code: 4, stdout: 'not-found', stderr: 'warning: something else' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('win32: maps a schtasks "Status: Disabled" line to disabled', async () => {
    const { exec } = fakeExec([{ code: 0, stdout: 'TaskName: X\r\nStatus:               Disabled\r\n', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });

  it('win32: maps a schtasks "Status: Ready" line to enabled', async () => {
    const { exec } = fakeExec([{ code: 0, stdout: 'TaskName: X\r\nStatus:               Ready\r\n', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);
    await expect(scheduler.query()).resolves.toBe('enabled');
  });

  it('win32: maps schtasks failure (task not found) to disabled', async () => {
    const { exec } = fakeExec([new Error('ERROR: The system cannot find the file specified.')]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);
    await expect(scheduler.query()).resolves.toBe('disabled');
  });
});

describe('unregister', () => {
  it('darwin: boots the job out and removes the plist, returning removed', async () => {
    const { exec, calls } = fakeExec([OK]);
    const fs = fakeFs([PLIST_PATH]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), LAUNCHD_LABEL);

    const result = await scheduler.unregister();

    expect(result).toEqual({ removed: true });
    expect(calls).toEqual([{ command: 'launchctl', args: ['bootout', `gui/501/${LAUNCHD_LABEL}`] }]);
    expect(fs.removed).toContain(PLIST_PATH);
  });

  it('darwin: removes a plist that is not loaded and still reports it removed', async () => {
    const { exec, calls } = fakeExec([FAIL, FAIL]);
    const fs = fakeFs([PLIST_PATH]);
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => void sleeps.push(ms);
    const scheduler = createScheduler({ ...baseDeps('darwin', exec, fs), sleep }, LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: true });
    expect(calls.map((call) => call.args[0])).toEqual(['bootout', 'print']);
    expect(sleeps).toEqual([]);
    expect(fs.removed).toContain(PLIST_PATH);
  });

  it('darwin: a job launchd refuses to boot out is not reported removed, with the bootout\'s output; its plist is removed', async () => {
    const { exec, calls } = fakeExec([FAIL, OK]);
    const fs = fakeFs([PLIST_PATH]);
    const sleeps: { ms: number; afterCalls: number }[] = [];
    const sleep = async (ms: number): Promise<void> => void sleeps.push({ ms, afterCalls: calls.length });
    const scheduler = createScheduler({ ...baseDeps('darwin', exec, fs), sleep }, LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'boom', command: 'launchctl' });
    expect(calls).toEqual([
      { command: 'launchctl', args: ['bootout', `gui/501/${LAUNCHD_LABEL}`] },
      { command: 'launchctl', args: ['print', `gui/501/${LAUNCHD_LABEL}`] },
      { command: 'launchctl', args: ['print', `gui/501/${LAUNCHD_LABEL}`] }
    ]);
    expect(sleeps).toEqual([{ ms: 1000, afterCalls: 2 }]);
    expect(fs.removed).toContain(PLIST_PATH);
  });

  it('darwin: a bootout that answers as failed and finishes a moment later is reported removed', async () => {
    const { exec, calls } = fakeExec([FAIL, OK, FAIL]);
    const sleeps: { ms: number; afterCalls: number }[] = [];
    const sleep = async (ms: number): Promise<void> => void sleeps.push({ ms, afterCalls: calls.length });
    const scheduler = createScheduler({ ...baseDeps('darwin', exec, fakeFs([PLIST_PATH])), sleep }, LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: true });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([{ ms: 1000, afterCalls: 2 }]);
  });

  it('darwin: not removed, with the bootout\'s reason, when nothing was registered', async () => {
    const { exec } = fakeExec([new Error('not found')]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'not found', command: 'launchctl' });
  });

  it('darwin: a retry whose plist is already gone and whose bootout is refused answers the bootout\'s output', async () => {
    const { exec, calls } = fakeExec([{ code: 5, stdout: '', stderr: 'Boot-out failed: 5: Input/output error' }]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({
      removed: false,
      reason: 'Boot-out failed: 5: Input/output error',
      command: 'launchctl'
    });
    expect(calls.map((call) => call.args[0])).toEqual(['bootout']);
  });

  it('darwin: a refused bootout that printed nothing answers its exit code', async () => {
    const { exec } = fakeExec([{ code: 1, stdout: '', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'exited with code 1', command: 'launchctl' });
  });

  it('darwin: a plist that cannot be removed is not removed, with the removal\'s error and no command, whatever the bootout did', async () => {
    const { exec } = fakeExec([OK]);
    const fs = fakeFs([PLIST_PATH]);
    fs.rm = async (path: string) => {
      throw Object.assign(new Error(`EACCES: permission denied, unlink '${path}'`), { code: 'EACCES' });
    };
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({
      removed: false,
      reason: `EACCES: permission denied, unlink '${PLIST_PATH}'`
    });
  });

  it('darwin: a refused bootout and a plist that cannot be removed answer the removal\'s error', async () => {
    const { exec } = fakeExec([FAIL]);
    const fs = fakeFs([PLIST_PATH]);
    fs.rm = async () => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    };
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'EPERM: operation not permitted' });
  });

  it('linux: disables a timer that is already disabled, removes both units and reloads systemd', async () => {
    const { exec, calls } = fakeExec([OK, OK]);
    const fs = fakeFs([SERVICE_PATH, TIMER_PATH]);
    const scheduler = createScheduler(baseDeps('linux', exec, fs), SYSTEMD_UNIT_NAME);

    const result = await scheduler.unregister();

    expect(result).toEqual({ removed: true });
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'disable', '--now', `${SYSTEMD_UNIT_NAME}.timer`] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] }
    ]);
    expect(fs.removed).toEqual(expect.arrayContaining([SERVICE_PATH, TIMER_PATH]));
  });

  it('linux: a timer systemd refuses to stop is not reported removed, with the disable\'s output; its units are removed', async () => {
    const { exec, calls } = fakeExec([FAIL, OK, OK, { code: 0, stdout: 'active', stderr: '' }]);
    const fs = fakeFs([SERVICE_PATH, TIMER_PATH]);
    const scheduler = createScheduler(baseDeps('linux', exec, fs), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'boom', command: 'systemctl' });
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'disable', '--now', `${SYSTEMD_UNIT_NAME}.timer`] },
      { command: 'systemctl', args: ['--user', 'stop', `${SYSTEMD_UNIT_NAME}.timer`] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'is-active', `${SYSTEMD_UNIT_NAME}.timer`] }
    ]);
    expect(fs.removed).toEqual(expect.arrayContaining([SERVICE_PATH, TIMER_PATH]));
  });

  it('linux: a timer whose disable failed and that is inactive is reported removed with its units', async () => {
    const { exec } = fakeExec([FAIL, FAIL, OK, { code: 3, stdout: 'inactive', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs([SERVICE_PATH, TIMER_PATH])), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: true });
  });

  it('linux: a stop that failed gives its output as the reason', async () => {
    const { exec } = fakeExec([
      FAIL,
      { code: 1, stdout: '', stderr: 'Failed to stop codemie-analytics-sync.timer: Access denied' },
      OK,
      { code: 0, stdout: 'active', stderr: '' }
    ]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs([SERVICE_PATH, TIMER_PATH])), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({
      removed: false,
      reason: 'Failed to stop codemie-analytics-sync.timer: Access denied',
      command: 'systemctl'
    });
  });

  it('linux: a timer with no unit file that stop stopped is reported removed', async () => {
    const { exec, calls } = fakeExec([FAIL, OK, { code: 4, stdout: '', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: true });
    expect(calls.map((call) => call.args[1])).toEqual(['disable', 'stop', 'is-active']);
  });

  it('linux: an is-active that cannot be asked (no user bus) is no stop: not removed', async () => {
    const { exec } = fakeExec([FAIL, OK, OK, { code: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' }]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs([SERVICE_PATH, TIMER_PATH])), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'boom', command: 'systemctl' });
  });

  it('linux: not removed when no unit exists, with the disable\'s output', async () => {
    const { exec } = fakeExec([FAIL]);
    const scheduler = createScheduler(baseDeps('linux', exec, fakeFs()), SYSTEMD_UNIT_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'boom', command: 'systemctl' });
  });

  it('win32: deletes a task disabled outside the CLI and reports it removed', async () => {
    const { exec, calls } = fakeExec([OK]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);

    const result = await scheduler.unregister();

    expect(result).toEqual({ removed: true });
    expect(calls).toEqual([{ command: 'schtasks', args: ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME] }]);
  });

  it('win32: not removed when the delete fails, with schtasks\' output', async () => {
    const { exec } = fakeExec([FAIL]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'boom', command: 'schtasks' });
  });

  it('win32: a schtasks that cannot be spawned answers its message, never throws', async () => {
    const { exec } = fakeExec([new Error('spawn schtasks ENOENT')]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), WINDOWS_TASK_NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false, reason: 'spawn schtasks ENOENT', command: 'schtasks' });
  });

  it('an unknown platform: not removed', async () => {
    const { exec, calls } = fakeExec([]);
    const scheduler = createScheduler(baseDeps('freebsd' as NodeJS.Platform, exec, fakeFs()), LAUNCHD_LABEL);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: false });
    expect(calls).toEqual([]);
  });
});

describe('custom task names', () => {
  const NAME = 'my-custom-task';
  const customPlist = join('/home/dev', 'Library', 'LaunchAgents', `${NAME}.plist`);
  const customService = join(UNIT_DIR, `${NAME}.service`);
  const customTimer = join(UNIT_DIR, `${NAME}.timer`);

  it('darwin: register writes <name>.plist with that label and bootstraps gui/<uid>/<name>', async () => {
    const { exec, calls } = fakeExec([FAIL, OK]);
    const fs = fakeFs();

    await createScheduler(baseDeps('darwin', exec, fs), NAME).register(CMD, '07:05');

    expect(String(fs.writes.find((w) => w.path === customPlist)?.data)).toContain(`<key>Label</key>\n    <string>${NAME}</string>`);
    expect(fs.writes.map((w) => w.path)).not.toContain(PLIST_PATH);
    expect(calls).toEqual([
      { command: 'launchctl', args: ['bootout', `gui/501/${NAME}`] },
      { command: 'launchctl', args: ['bootstrap', 'gui/501', customPlist] }
    ]);
  });

  it('darwin: unregister and query target the custom name only', async () => {
    const { exec, calls } = fakeExec([OK, OK]);
    const fs = fakeFs([customPlist, PLIST_PATH]);
    const scheduler = createScheduler(baseDeps('darwin', exec, fs), NAME);

    await expect(scheduler.unregister()).resolves.toEqual({ removed: true });
    await expect(scheduler.query()).resolves.toBe('enabled');

    expect(calls).toEqual([
      { command: 'launchctl', args: ['bootout', `gui/501/${NAME}`] },
      { command: 'launchctl', args: ['print', `gui/501/${NAME}`] }
    ]);
    expect(fs.removed).toEqual([customPlist]);
  });

  it('linux: register writes <name>.service/.timer and enables <name>.timer', async () => {
    const { exec, calls } = fakeExec([OK, OK, OK]);
    const fs = fakeFs();

    await createScheduler(baseDeps('linux', exec, fs), NAME).register(CMD, '07:05');

    expect(fs.writes.map((w) => w.path)).toEqual([customService, customTimer]);
    expect(calls[1]).toEqual({ command: 'systemctl', args: ['--user', 'enable', '--now', `${NAME}.timer`] });
  });

  it('linux: unregister disables <name>.timer and removes only its unit files', async () => {
    const { exec, calls } = fakeExec([OK, OK]);
    const fs = fakeFs([customService, customTimer, SERVICE_PATH, TIMER_PATH]);

    await expect(createScheduler(baseDeps('linux', exec, fs), NAME).unregister()).resolves.toEqual({ removed: true });

    expect(calls[0]).toEqual({ command: 'systemctl', args: ['--user', 'disable', '--now', `${NAME}.timer`] });
    expect(fs.removed).toEqual(expect.arrayContaining([customService, customTimer]));
    expect(fs.removed).not.toContain(SERVICE_PATH);
  });

  it('linux: query asks is-enabled for <name>.timer', async () => {
    const { exec, calls } = fakeExec([{ code: 0, stdout: 'enabled', stderr: '' }]);

    await createScheduler(baseDeps('linux', exec, fakeFs()), NAME).query();

    expect(calls).toEqual([{ command: 'systemctl', args: ['--user', 'is-enabled', `${NAME}.timer`] }]);
  });

  it('win32: register, unregister and query pass the name to schtasks /TN', async () => {
    const taskName = 'My Custom Task';
    const { exec, calls } = fakeExec([FAIL, OK, OK, { code: 0, stdout: 'Status: Ready', stderr: '' }]);
    const scheduler = createScheduler(baseDeps('win32', exec, fakeFs()), taskName);

    await scheduler.register(CMD, '07:05');
    await scheduler.unregister();
    await scheduler.query();

    expect(calls[0]).toEqual({ command: 'schtasks', args: ['/Delete', '/F', '/TN', taskName] });
    expect(calls[1].args).toEqual(expect.arrayContaining(['/Create', '/TN', taskName]));
    expect(calls[2]).toEqual({ command: 'schtasks', args: ['/Delete', '/F', '/TN', taskName] });
    expect(calls[3]).toEqual({ command: 'schtasks', args: ['/Query', '/TN', taskName, '/FO', 'LIST', '/V'] });
  });
});

describe('exists', () => {
  const NAME = 'my-custom-task';
  const customPlist = join('/home/dev', 'Library', 'LaunchAgents', `${NAME}.plist`);
  const customService = join(UNIT_DIR, `${NAME}.service`);
  const customTimer = join(UNIT_DIR, `${NAME}.timer`);

  describe('darwin', () => {
    it('is present when launchctl print succeeds', async () => {
      const { exec, calls } = fakeExec([OK]);
      await expect(createScheduler(baseDeps('darwin', exec, fakeFs()), NAME).exists()).resolves.toBe('present');
      expect(calls).toEqual([{ command: 'launchctl', args: ['print', `gui/501/${NAME}`] }]);
    });

    it('is present when only the plist file is left (not loaded)', async () => {
      const { exec } = fakeExec([FAIL]);
      await expect(createScheduler(baseDeps('darwin', exec, fakeFs([customPlist])), NAME).exists()).resolves.toBe('present');
    });

    it('is absent when neither the job nor the plist exists', async () => {
      const { exec } = fakeExec([FAIL]);
      await expect(createScheduler(baseDeps('darwin', exec, fakeFs()), NAME).exists()).resolves.toBe('absent');
    });

    it('is unknown when the probe throws', async () => {
      const { exec } = fakeExec([new Error('launchctl missing')]);
      await expect(createScheduler(baseDeps('darwin', exec, fakeFs()), NAME).exists()).resolves.toBe('unknown');
    });
  });

  describe('linux', () => {
    it.each([[customService], [customTimer]])('is present when %s exists, without calling systemctl', async (file) => {
      const { exec, calls } = fakeExec([]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs([file])), NAME).exists()).resolves.toBe('present');
      expect(calls).toHaveLength(0);
    });

    it('is present when is-enabled exits 0', async () => {
      const { exec } = fakeExec([{ code: 0, stdout: 'enabled', stderr: '' }]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('present');
    });

    it('is present for a known non-enabled state such as masked', async () => {
      const { exec } = fakeExec([{ code: 1, stdout: 'masked\n', stderr: '' }]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('present');
    });

    const noUnitFile: ExecResult = { code: 1, stdout: '', stderr: `Failed to get unit file state for ${NAME}.timer: No such file or directory` };

    it('is absent when systemd says the unit file does not exist and the timer is not active', async () => {
      const { exec } = fakeExec([noUnitFile, FAIL]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('absent');
    });

    it('is present for a timer that is still active with no unit file', async () => {
      const { exec, calls } = fakeExec([noUnitFile, OK]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('present');
      expect(calls[1]).toEqual({ command: 'systemctl', args: ['--user', 'is-active', `${NAME}.timer`] });
    });

    it('is absent when is-enabled prints "not-found" (newer systemd) and the timer is not active', async () => {
      const { exec } = fakeExec([{ code: 4, stdout: 'not-found\n', stderr: '' }, FAIL]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('absent');
    });

    it('is unknown when the failure is not a not-found message', async () => {
      const { exec } = fakeExec([{ code: 1, stdout: '', stderr: 'Failed to connect to bus' }]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('unknown');
    });

    it('is unknown when the probe throws', async () => {
      const { exec } = fakeExec([new Error('spawn systemctl ENOENT')]);
      await expect(createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists()).resolves.toBe('unknown');
    });
  });

  describe('win32', () => {
    const listing = (...names: string[]): ExecResult => ({
      code: 0,
      stdout: names.map((n) => `"\\${n.replace(/"/g, '""')}","N/A","Ready"`).join('\r\n') + '\r\n',
      stderr: ''
    });

    it('is present when the task is in the CSV listing, case-insensitively', async () => {
      const { exec, calls } = fakeExec([listing('Other', 'MY CUSTOM TASK')]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Custom Task').exists()).resolves.toBe('present');
      expect(calls).toEqual([{ command: 'schtasks', args: ['/Query', '/FO', 'CSV', '/NH'] }]);
    });

    it('matches names holding quotes through CSV unescaping', async () => {
      const { exec } = fakeExec([listing('say "hi"')]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'say "hi"').exists()).resolves.toBe('present');
    });

    it('is absent when only other tasks are listed, including a longer name with the same prefix', async () => {
      const { exec } = fakeExec([listing('My Custom Task 2', 'Other')]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Custom Task').exists()).resolves.toBe('absent');
    });

    it('is absent for an empty listing', async () => {
      const { exec } = fakeExec([{ code: 0, stdout: '', stderr: '' }]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Custom Task').exists()).resolves.toBe('absent');
    });

    it('is unknown when schtasks exits non-zero', async () => {
      const { exec } = fakeExec([FAIL]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Custom Task').exists()).resolves.toBe('unknown');
    });

    it('is unknown when the probe throws', async () => {
      const { exec } = fakeExec([new Error('spawn schtasks ENOENT')]);
      await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Custom Task').exists()).resolves.toBe('unknown');
    });
  });

  it('is unknown on an unsupported platform', async () => {
    const { exec } = fakeExec([]);
    await expect(createScheduler(baseDeps('freebsd' as NodeJS.Platform, exec, fakeFs()), NAME).exists()).resolves.toBe('unknown');
  });

  describe('bounded', () => {
    const recording = (responses: ExecResult[]) => {
      const seen: Array<{ command: string; args: string[]; options: unknown }> = [];
      const exec = (async (command: string, args: string[] = [], options?: unknown) => {
        seen.push({ command, args, options });
        return responses[seen.length - 1] ?? FAIL;
      }) as never;
      return { exec, seen };
    };
    const BOUND = { timeout: 3000, closeStdin: true };

    it('darwin: launchctl print gets the timeout', async () => {
      const { exec, seen } = recording([FAIL]);
      await createScheduler(baseDeps('darwin', exec, fakeFs()), NAME).exists(3000);
      expect(seen[0].options).toMatchObject(BOUND);
    });

    it('linux: is-enabled and is-active get the timeout', async () => {
      const { exec, seen } = recording([{ code: 1, stdout: '', stderr: 'No such file or directory' }, FAIL]);
      await createScheduler(baseDeps('linux', exec, fakeFs()), NAME).exists(3000);
      expect(seen.map((c) => c.args[1])).toEqual(['is-enabled', 'is-active']);
      for (const call of seen) expect(call.options).toMatchObject(BOUND);
    });

    it('win32: the listing gets the timeout', async () => {
      const { exec, seen } = recording([{ code: 0, stdout: '', stderr: '' }]);
      await createScheduler(baseDeps('win32', exec, fakeFs()), NAME).exists(3000);
      expect(seen[0].options).toMatchObject(BOUND);
    });

    it('a probe that times out is unknown', async () => {
      const exec = (async () => { throw new Error('Command timed out after 3000ms'); }) as never;
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        await expect(createScheduler(baseDeps(platform, exec, fakeFs()), NAME).exists(3000)).resolves.toBe('unknown');
      }
    });

    it('without a bound the probes run as before, with no options', async () => {
      const { exec, seen } = recording([FAIL]);
      await createScheduler(baseDeps('darwin', exec, fakeFs()), NAME).exists();
      expect(seen[0].options).toBeUndefined();
    });
  });
});

describe('command', () => {
  const ENV_CMD: JobCommand = { ...CMD, env: { CODEMIE_HOME: '/home/dev/alt home' } };

  it('darwin: reads the command of the registered plist, its environment included', async () => {
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('darwin', fakeExec([]).exec, fs), 'my.job');
    await scheduler.register(ENV_CMD, '07:05');

    await expect(scheduler.command()).resolves.toEqual(ENV_CMD);
  });

  it('linux: reads the command of the registered service, its environment included', async () => {
    const fs = fakeFs();
    const scheduler = createScheduler(baseDeps('linux', fakeExec([]).exec, fs), 'my-job');
    await scheduler.register(ENV_CMD, '07:05');

    await expect(scheduler.command()).resolves.toEqual(ENV_CMD);
  });

  it('win32: reads the command of the task schtasks answers as XML', async () => {
    const winCmd: JobCommand = { node: 'C:\\nodejs\\node.exe', entry: 'C:\\npm\\bin\\codemie.js', args: CMD.args, env: { CODEMIE_HOME: 'C:\\alt home' } };
    const { exec, calls } = fakeExec([{ code: 0, stdout: taskSchedulerXml(winCmd, '07:05'), stderr: '' }]);

    await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Task').command()).resolves.toEqual(winCmd);
    expect(calls).toEqual([{ command: 'schtasks', args: ['/Query', '/TN', 'My Task', '/XML'] }]);
  });

  it.each(['darwin', 'linux'] as const)('%s: answers null for an absent job', async (platform) => {
    await expect(createScheduler(baseDeps(platform, fakeExec([]).exec, fakeFs()), 'gone').command()).resolves.toBeNull();
  });

  it('win32: a bound reaches the schtasks query', async () => {
    const seen: unknown[] = [];
    const exec = (async (_c: string, _a: string[], options?: unknown) => { seen.push(options); return FAIL; }) as never;
    await createScheduler(baseDeps('win32', exec, fakeFs()), 'My Task').command(3000);
    expect(seen[0]).toMatchObject({ timeout: 3000, closeStdin: true });
  });

  it('win32: answers null for an absent task (schtasks exits non-zero)', async () => {
    await expect(createScheduler(baseDeps('win32', fakeExec([FAIL]).exec, fakeFs()), 'gone').command()).resolves.toBeNull();
  });

  it('darwin: answers null for a broken plist', async () => {
    const fs = fakeFs([], { [join('/home/dev', 'Library', 'LaunchAgents', 'broken.plist')]: '<plist><dict>' });
    await expect(createScheduler(baseDeps('darwin', fakeExec([]).exec, fs), 'broken').command()).resolves.toBeNull();
  });

  it('linux: answers null for a broken service', async () => {
    const fs = fakeFs([], { [join(UNIT_DIR, 'broken.service')]: '[Service]\nExecStart="/usr/bin/node\n' });
    await expect(createScheduler(baseDeps('linux', fakeExec([]).exec, fs), 'broken').command()).resolves.toBeNull();
  });

  it('win32: answers null for a task text that does not parse', async () => {
    const { exec } = fakeExec([{ code: 0, stdout: 'not xml', stderr: '' }]);
    await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'broken').command()).resolves.toBeNull();
  });

  it('win32: answers null for a task read back with a character the console could not carry', async () => {
    const winCmd: JobCommand = { node: 'C:\\nodejs\\node.exe', entry: 'C:\\Users\\J\uFFFDrg\\bin\\codemie.js', args: CMD.args, env: {} };
    const { exec } = fakeExec([{ code: 0, stdout: taskSchedulerXml(winCmd, '07:05'), stderr: '' }]);
    await expect(createScheduler(baseDeps('win32', exec, fakeFs()), 'My Task').command()).resolves.toBeNull();
  });
});

describe('findSyncJobs', () => {
  const syncA: JobCommand = { ...CMD, entry: '/a/bin/codemie.js', env: { CODEMIE_HOME: '/home/dev/a' } };
  const syncB: JobCommand = { ...CMD, entry: '/b/bin/codemie.js' };
  const foreign: JobCommand = { node: '/usr/bin/python3', entry: '/opt/tool/run.py', args: ['--daily'], env: {} };
  const agents = join('/home/dev', 'Library', 'LaunchAgents');

  it('darwin: names the LaunchAgents whose command is a sync job', async () => {
    const fs = fakeFs([join(agents, 'notes.txt')], {
      [join(agents, 'sync.a.plist')]: launchdPlist(syncA, '03:00', '/tmp/log', 'sync.a'),
      [join(agents, 'sync.b.plist')]: launchdPlist(syncB, '03:00', '/tmp/log', 'sync.b'),
      [join(agents, 'other.tool.plist')]: launchdPlist(foreign, '03:00', '/tmp/log', 'other.tool')
    });

    const found = await findSyncJobs(baseDeps('darwin', fakeExec([]).exec, fs));

    expect(found.map((job) => job.name).sort()).toEqual(['sync.a', 'sync.b']);
    expect(found.find((job) => job.name === 'sync.a')?.command).toEqual(syncA);
  });

  it('linux: names the user services whose command is a sync job', async () => {
    const fs = fakeFs([join(UNIT_DIR, 'sync-a.timer')], {
      [join(UNIT_DIR, 'sync-a.service')]: systemdUnits(syncA, '03:00').service,
      [join(UNIT_DIR, 'sync-b.service')]: systemdUnits(syncB, '03:00').service,
      [join(UNIT_DIR, 'other.service')]: systemdUnits(foreign, '03:00').service
    });

    const found = await findSyncJobs(baseDeps('linux', fakeExec([]).exec, fs));

    expect(found.map((job) => job.name).sort()).toEqual(['sync-a', 'sync-b']);
  });

  it('win32: names the top-level tasks whose command is a sync job', async () => {
    const listing: ExecResult = {
      code: 0,
      stdout: ['"\\Sync A","N/A","Ready"', '"\\Other","N/A","Ready"', '"\\Microsoft\\Windows\\Deep","N/A","Ready"', '"\\Sync B","N/A","Ready"', ''].join('\r\n'),
      stderr: ''
    };
    const xml = (cmd: JobCommand): ExecResult => ({ code: 0, stdout: taskSchedulerXml(cmd, '03:00'), stderr: '' });
    const { exec, calls } = fakeExec([listing, xml(syncA), xml(foreign), xml(syncB)]);

    const found = await findSyncJobs(baseDeps('win32', exec, fakeFs()));

    expect(found.map((job) => job.name)).toEqual(['Sync A', 'Sync B']);
    expect(calls.slice(1).map((call) => call.args)).toEqual([
      ['/Query', '/TN', 'Sync A', '/XML'],
      ['/Query', '/TN', 'Other', '/XML'],
      ['/Query', '/TN', 'Sync B', '/XML']
    ]);
  });

  it('win32: the listing and each /XML query run bounded; a query that rejects passes its task over', async () => {
    const listing: ExecResult = {
      code: 0,
      stdout: ['"\\Hung","N/A","Ready"', '"\\Sync A","N/A","Ready"', ''].join('\r\n'),
      stderr: ''
    };
    const calls: { args: string[]; options: unknown }[] = [];
    const exec = (async (_command: string, args: string[] = [], options?: unknown) => {
      calls.push({ args, options });
      if (args.includes('Hung')) throw new Error('Command timed out after 30000ms');
      return args.includes('/XML') ? { code: 0, stdout: taskSchedulerXml(syncA, '03:00'), stderr: '' } : listing;
    }) as unknown as typeof realExec;

    const found = await findSyncJobs(baseDeps('win32', exec, fakeFs()));

    expect(found.map((job) => job.name)).toEqual(['Sync A']);
    // Each query is bounded by what is left of the search's one deadline of 30 s.
    const bounded = { timeout: expect.toSatisfy((ms: number) => ms > 0 && ms <= 30_000), closeStdin: true, killGraceMs: 500 };
    expect(calls).toEqual([
      { args: ['/Query', '/FO', 'CSV', '/NH'], options: bounded },
      { args: ['/Query', '/TN', 'Hung', '/XML'], options: bounded },
      { args: ['/Query', '/TN', 'Sync A', '/XML'], options: bounded }
    ]);
  });

  it('win32: one deadline of 30 s for the whole search; what was not read by then is not found', async () => {
    const listing: ExecResult = { code: 0, stdout: ['"\\Sync A","N/A","Ready"', '"\\Hangs","N/A","Ready"', ''].join('\r\n'), stderr: '' };
    const exec = (async (_command: string, args: string[] = []) => {
      if (args.includes('Hangs')) return new Promise<never>(() => undefined);
      return args.includes('/XML') ? { code: 0, stdout: taskSchedulerXml(syncA, '03:00'), stderr: '' } : listing;
    }) as unknown as typeof realExec;
    vi.useFakeTimers();
    try {
      const search = findSyncJobs(baseDeps('win32', exec, fakeFs()));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await Promise.race([search, Promise.resolve('still searching')])).toEqual([{ name: 'Sync A', command: syncA }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['darwin', 'linux'] as const)('%s: answers [] when the folder does not exist', async (platform) => {
    await expect(findSyncJobs(baseDeps(platform, fakeExec([]).exec, fakeFs()))).resolves.toEqual([]);
  });

  it('win32: answers [] when the listing fails', async () => {
    await expect(findSyncJobs(baseDeps('win32', fakeExec([new Error('spawn schtasks ENOENT')]).exec, fakeFs()))).resolves.toEqual([]);
  });

  it('skips a job that cannot be read', async () => {
    const fs = fakeFs([], {
      [join(agents, 'sync.a.plist')]: launchdPlist(syncA, '03:00', '/tmp/log', 'sync.a'),
      [join(agents, 'broken.plist')]: '<plist>'
    });
    const found = await findSyncJobs(baseDeps('darwin', fakeExec([]).exec, fs));
    expect(found.map((job) => job.name)).toEqual(['sync.a']);
  });
});

describe('ownedKeptNames', () => {
  const syncRun = (env: Record<string, string>): JobCommand => ({ ...CMD, env });
  const raw = JSON.stringify({ taskName: 'gone', taskNames: ['gone', 'mine', 'theirs', 'backup'] });
  const commands: Record<string, JobCommand | null> = {
    gone: null,
    mine: syncRun({ CODEMIE_HOME: '/homes/a/.codemie' }),
    theirs: syncRun({ CODEMIE_HOME: '/homes/b/.codemie' }),
    backup: { node: '/usr/bin/python3', entry: '/opt/backup/run.py', args: ['--nightly'], env: {} }
  };

  it('keeps a name with no command and one with this home\'s sync run; drops another home\'s and another program\'s', async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      await expect(ownedKeptNames(raw, async (name) => commands[name] ?? null)).resolves.toEqual(['gone', 'mine']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('no settings file: none', async () => {
    await expect(ownedKeptNames(null, async () => null)).resolves.toEqual([]);
  });
});

describe('register on win32 with an environment', () => {
  const sentXml = (fs: FakeFs): string => (fs.writes[0].data as Buffer).subarray(2).toString('utf16le');

  it('runs the task through cmd.exe with a clean CODEMIE_HOME', async () => {
    const fs = fakeFs();
    const result = await createScheduler(baseDeps('win32', fakeExec([]).exec, fs), 'T').register(
      { ...CMD, node: 'C:\\node.exe', entry: 'C:\\npm\\codemie.js', env: { CODEMIE_HOME: 'C:\\a b' } },
      '07:05'
    );
    expect(result).toEqual({});
    expect(sentXml(fs)).toContain('set &quot;CODEMIE_HOME=C:\\a b&quot;');
  });

  it('leaves out a CODEMIE_HOME holding % and warns', async () => {
    const fs = fakeFs();
    const result = await createScheduler(baseDeps('win32', fakeExec([]).exec, fs), 'T').register(
      { ...CMD, node: 'C:\\node.exe', entry: 'C:\\npm\\codemie.js', env: { CODEMIE_HOME: 'C:\\a%b' } },
      '07:05'
    );
    expect(sentXml(fs)).not.toContain('set ');
    expect(sentXml(fs)).toContain('<Command>C:\\node.exe</Command>');
    expect(result).toEqual({
      envWarning:
        'CODEMIE_HOME holds % or " and is not passed to the Windows job: the job runs without it; choose a value without them and run the `codemie analytics sync install` line your team lead shared again'
    });
  });

  it('leaves out a clean CODEMIE_HOME when the entry path holds % and warns', async () => {
    const fs = fakeFs();
    const result = await createScheduler(baseDeps('win32', fakeExec([]).exec, fs), 'T').register(
      { ...CMD, node: 'C:\\node.exe', entry: 'C:\\100%\\codemie.js', env: { CODEMIE_HOME: 'C:\\clean' } },
      '07:05'
    );
    expect(sentXml(fs)).not.toContain('set ');
    expect(result).toEqual({
      envWarning: 'the Node or CLI path holds %: CODEMIE_HOME is not passed to the Windows job; the job runs without it'
    });
  });
});
