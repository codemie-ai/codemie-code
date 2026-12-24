/**
 * Codebase Memory UI daemon state tests
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFile, unlink, writeFile } from 'fs/promises';

const TEST_STATE_FILE = join(tmpdir(), `codemie-codebase-ui-test-${Date.now()}.json`);

vi.mock('../../../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/paths.js')>();
  return {
    ...actual,
    getCodemieHome: () => tmpdir(),
    getDirname: () => tmpdir(),
  };
});

vi.mock('../../../../utils/processes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/processes.js')>();
  return { ...actual, spawnDetached: vi.fn(() => process.pid) };
});

vi.mock('../../../../utils/exec.js', () => ({ exec: vi.fn() }));

import {
  checkCodebaseUiStatus,
  clearCodebaseUiState,
  isPortAvailable,
  readCodebaseUiState,
  spawnCodebaseUi,
  stopCodebaseUi,
  writeCodebaseUiState,
  type CodebaseUiState,
} from '../daemon-manager.js';
import { exec } from '../../../../utils/exec.js';
import { spawnDetached } from '../../../../utils/processes.js';
import { ToolExecutionError } from '../../../../utils/errors.js';

const SAMPLE_STATE: CodebaseUiState = {
  pid: process.pid,
  port: 9749,
  url: 'http://localhost:9749',
  startedAt: new Date().toISOString(),
};

describe('Codebase Memory UI daemon manager', () => {
  afterEach(async () => {
    try {
      await unlink(TEST_STATE_FILE);
    } catch {
      // ignore
    }
  });

  it('writes and reads UI state', async () => {
    await writeCodebaseUiState(SAMPLE_STATE, TEST_STATE_FILE);

    expect(existsSync(TEST_STATE_FILE)).toBe(true);
    await expect(readCodebaseUiState(TEST_STATE_FILE)).resolves.toMatchObject({
      port: 9749,
      url: 'http://localhost:9749',
    });
  });

  it('cleans stale state when the recorded process is not alive', async () => {
    await writeCodebaseUiState({ ...SAMPLE_STATE, pid: 9999999 }, TEST_STATE_FILE);

    const status = await checkCodebaseUiStatus(TEST_STATE_FILE);

    expect(status.status).toBe('stopped');
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('spawns the Codebase Memory UI daemon and waits for its state file', async () => {
    setTimeout(() => {
      void writeCodebaseUiState(
        {
          pid: process.pid,
          childPid: 12346,
          port: 9750,
          url: 'http://localhost:9750',
          startedAt: new Date().toISOString(),
        },
        TEST_STATE_FILE
      );
    }, 10);

    const state = await spawnCodebaseUi({
      port: 9750,
      stateFile: TEST_STATE_FILE,
      readinessTimeoutMs: 1000,
    });

    expect(spawnDetached).toHaveBeenCalledWith(
      process.execPath,
      [
        join(tmpdir(), '../../../../bin/codebase-memory-ui-daemon.js'),
        '--port',
        '9750',
        '--state-file',
        TEST_STATE_FILE,
      ],
      { stdio: 'ignore' }
    );
    expect(state).toMatchObject({
      pid: process.pid,
      port: 9750,
      url: 'http://localhost:9750',
    });
  });

  it('clears state without throwing', async () => {
    await writeFile(TEST_STATE_FILE, '{}', 'utf-8');

    await expect(clearCodebaseUiState(TEST_STATE_FILE)).resolves.not.toThrow();
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('reports a port as unavailable when a local server is listening', async () => {
    const net = await import('node:net');
    const server = net.createServer();

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP server address');
    }

    await expect(isPortAvailable(address.port)).resolves.toBe(false);

    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
});

describe('Codebase Memory UI daemon identity in the manager', () => {
  const PID = 4242;
  const OTHER_PID = 4343;
  const PLATFORM = process.platform;
  const DAEMON_LINE = `node /x/codebase-memory-ui-daemon.js --port 9749 --state-file ${TEST_STATE_FILE}`;
  const reply = (stdout: string) => ({ code: 0, stdout, stderr: '' });
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const savedPid = async () => JSON.parse(await readFile(TEST_STATE_FILE, 'utf-8')).pid;
  let kill: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.mocked(exec).mockReset();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    await writeCodebaseUiState({ ...SAMPLE_STATE, pid: PID }, TEST_STATE_FILE);
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: PLATFORM, configurable: true });
    kill.mockRestore();
    await clearCodebaseUiState(TEST_STATE_FILE);
  });

  it('judges again before the signal', async () => {
    vi.mocked(exec).mockResolvedValueOnce(reply(DAEMON_LINE)).mockRejectedValue(new Error('timed out'));

    await expect(checkCodebaseUiStatus(TEST_STATE_FILE)).resolves.toMatchObject({ status: 'running' });
    await expect(stopCodebaseUi(TEST_STATE_FILE)).rejects.toThrow(`pid ${PID}`);
    expect(kill).not.toHaveBeenCalledWith(PID, 'SIGTERM');
    expect(existsSync(TEST_STATE_FILE)).toBe(true);
  });

  it('keeps a state rewritten while the saved pid was judged', async () => {
    vi.mocked(exec).mockImplementation(async () => {
      await writeCodebaseUiState({ ...SAMPLE_STATE, pid: OTHER_PID }, TEST_STATE_FILE);
      return reply('sleep 300');
    });

    await expect(checkCodebaseUiStatus(TEST_STATE_FILE)).resolves.toMatchObject({ status: 'stopped' });
    await expect(savedPid()).resolves.toBe(OTHER_PID);
  });

  it('reports not running when the daemon is gone at the signal', async () => {
    vi.mocked(exec).mockResolvedValue(reply(DAEMON_LINE));
    kill.mockImplementation((_pid: number, signal?: string | number) => {
      if (signal === 'SIGTERM') throw errno('ESRCH');
      return true;
    });

    await expect(stopCodebaseUi(TEST_STATE_FILE)).resolves.toBe('not-running');
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('throws when the signal is refused', async () => {
    vi.mocked(exec).mockResolvedValue(reply(DAEMON_LINE));
    kill.mockImplementation((_pid: number, signal?: string | number) => {
      if (signal === 'SIGTERM') throw errno('EPERM');
      return true;
    });

    await expect(stopCodebaseUi(TEST_STATE_FILE)).rejects.toThrow(ToolExecutionError);
    expect(existsSync(TEST_STATE_FILE)).toBe(true);
  });

  it('does not take another process state for the spawned daemon', async () => {
    vi.mocked(spawnDetached).mockReturnValueOnce(OTHER_PID);

    await expect(spawnCodebaseUi({ stateFile: TEST_STATE_FILE, readinessTimeoutMs: 250 }))
      .rejects.toThrow('did not become ready');
    await expect(savedPid()).resolves.toBe(PID);
  });

  it('leaves another process state when the spawned daemon exits', async () => {
    vi.mocked(spawnDetached).mockReturnValueOnce(OTHER_PID);
    kill.mockImplementation((pid: number) => {
      if (pid === OTHER_PID) throw errno('ESRCH');
      return true;
    });

    await expect(spawnCodebaseUi({ stateFile: TEST_STATE_FILE, readinessTimeoutMs: 1000 }))
      .rejects.toThrow('failed to start');
    await expect(savedPid()).resolves.toBe(PID);
  });
});
