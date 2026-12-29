/**
 * Codebase Memory commands against a saved pid: real commands and manager, mocked OS
 * @group unit
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOME = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codemie-ui-identity-'));
});

vi.mock('../../../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/paths.js')>();
  return { ...actual, getCodemieHome: () => HOME };
});

vi.mock('../../../../utils/processes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/processes.js')>();
  return { ...actual, spawnDetached: vi.fn() };
});

vi.mock('../../../../utils/exec.js', () => ({ exec: vi.fn() }));

vi.mock('../../../../utils/browser.js', () => ({ openUrlInBrowser: vi.fn() }));

vi.mock('../../../../frameworks/plugins/codebase-memory.plugin.js', () => ({
  CodebaseMemoryPlugin: vi.fn(function MockCodebaseMemoryPlugin() {
    return { isInstalled: vi.fn().mockResolvedValue(true) };
  }),
}));

import { exec } from '../../../../utils/exec.js';
import { openUrlInBrowser } from '../../../../utils/browser.js';
import { spawnDetached } from '../../../../utils/processes.js';
import { createCodebaseCommand } from '../index.js';

const STATE_FILE = join(HOME, 'codebase-memory-ui.json');
const SAVED_PID = 4242;
const NEW_PID = 5000;
const PLATFORM = process.platform;
const DAEMON_LINE = `node /x/codebase-memory-ui-daemon.js --port 9749 --state-file ${STATE_FILE}`;

const alive = new Set<number>();

function state(pid: number) {
  return { pid, port: 9749, url: 'http://localhost:9749', startedAt: new Date().toISOString() };
}

function savedPidRuns(line: string): void {
  vi.mocked(exec).mockResolvedValue({ code: 0, stdout: `${line}\n`, stderr: '' });
}

function run(command: string): Promise<unknown> {
  return createCodebaseCommand().parseAsync([command], { from: 'user' });
}

describe('codebase commands and the saved pid', () => {
  let kill: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  const output = () => [...log.mock.calls, ...errorLog.mock.calls].flat().join('\n');
  const sigterms = () => kill.mock.calls.filter(([, signal]) => signal === 'SIGTERM');

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    alive.clear();
    alive.add(SAVED_PID);
    writeFileSync(STATE_FILE, JSON.stringify(state(SAVED_PID)));
    kill = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      if (signal === 'SIGTERM') alive.delete(pid);
      return true;
    });
    vi.mocked(spawnDetached).mockImplementation(() => {
      alive.add(NEW_PID);
      writeFileSync(STATE_FILE, JSON.stringify(state(NEW_PID)));
      return NEW_PID;
    });
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: PLATFORM, configurable: true });
    process.exitCode = undefined;
    kill.mockRestore();
    log.mockRestore();
    errorLog.mockRestore();
  });

  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true });
  });

  it('stop sends no signal to a reused pid and clears the state', async () => {
    savedPidRuns('sleep 300');

    await run('stop');

    expect(sigterms()).toEqual([]);
    expect(existsSync(STATE_FILE)).toBe(false);
    expect(output()).toContain('is not running');
    expect(process.exitCode).toBeUndefined();
  });

  it('start sends no signal to a reused pid and starts the UI', async () => {
    savedPidRuns('sleep 300');

    await run('start');

    expect(sigterms()).toEqual([]);
    expect(spawnDetached).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(STATE_FILE, 'utf-8')).pid).toBe(NEW_PID);
  });

  it('stop signals a genuine daemon once', async () => {
    savedPidRuns(DAEMON_LINE);

    await run('stop');

    expect(sigterms()).toEqual([[SAVED_PID, 'SIGTERM']]);
    expect(existsSync(STATE_FILE)).toBe(false);
    expect(output()).toContain('Codebase Memory UI stopped');
  });

  it('start replaces a genuine daemon', async () => {
    savedPidRuns(DAEMON_LINE);

    await run('start');

    expect(sigterms()).toEqual([[SAVED_PID, 'SIGTERM']]);
    expect(spawnDetached).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'start', 'ui'])('%s reports a pid it cannot verify and does nothing', async (command) => {
    savedPidRuns('(node)');

    await run(command);

    expect(errorLog.mock.calls.flat().join('\n')).toContain(`pid ${SAVED_PID}`);
    expect(output()).toContain(STATE_FILE);
    expect(process.exitCode).toBe(1);
    expect(sigterms()).toEqual([]);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(openUrlInBrowser).not.toHaveBeenCalled();
    expect(existsSync(STATE_FILE)).toBe(true);
  });

  it('status shows unknown for a pid it cannot verify', async () => {
    savedPidRuns('(node)');

    await run('status');

    expect(output()).toContain('unknown');
    expect(output()).toContain(STATE_FILE);
    expect(output()).not.toContain('running');
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['stop', 'start'])('%s prints a refused signal instead of reporting success', async (command) => {
    savedPidRuns(DAEMON_LINE);
    kill.mockImplementation((_pid: number, signal?: string | number) => {
      if (signal === 'SIGTERM') throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return true;
    });

    await run(command);

    expect(output()).toContain('operation not permitted');
    expect(output()).not.toContain('stopped');
    expect(process.exitCode).toBe(1);
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});
