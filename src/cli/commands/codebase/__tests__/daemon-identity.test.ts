/**
 * Codebase Memory UI daemon identity tests
 * @group unit
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), stat: vi.fn(actual.stat) };
});

vi.mock('../../../../utils/exec.js', () => ({ exec: vi.fn() }));

import { exec } from '../../../../utils/exec.js';
import { judgeDaemon, unverifiedMessage } from '../daemon-identity.js';

const PID = 4242;
const PLATFORM = process.platform;
const SCRIPT = '/opt/other install/bin/codebase-memory-ui-daemon.js';

let dir: string;
let stateFile: string;
let otherFile: string;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function answer(platform: NodeJS.Platform, argv: string[]): void {
  setPlatform(platform);
  if (platform === 'linux') {
    vi.mocked(readFile).mockResolvedValueOnce(`${argv.join('\0')}\0`);
    return;
  }
  const line = argv
    .map((arg) => (platform === 'win32' && arg.includes(' ') ? `"${arg}"` : arg))
    .join(' ');
  vi.mocked(exec).mockResolvedValue({ code: 0, stdout: `${line}\r\n`, stderr: '' });
}

function daemonArgv(value: string, script: string = SCRIPT): string[] {
  return ['/usr/local/bin/node', script, '--port', '9749', '--state-file', value];
}

function judge(overrides: { pid?: number; startedAt?: string } = {}) {
  return judgeDaemon({ pid: PID, startedAt: new Date().toISOString(), ...overrides }, stateFile);
}

describe('judgeDaemon', () => {
  let kill: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    dir = await mkdtemp(join(os.tmpdir(), 'codemie état dir-'));
    stateFile = join(dir, 'codebase memory ui.json');
    otherFile = join(dir, 'other.json');
    await writeFile(stateFile, '{}');
    await writeFile(otherFile, '{}');
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  });

  afterEach(() => {
    setPlatform(PLATFORM);
    kill.mockRestore();
  });

  it('is dead when there is no such process', async () => {
    kill.mockImplementation(() => {
      throw errno('ESRCH');
    });

    await expect(judge()).resolves.toBe('dead');
    expect(exec).not.toHaveBeenCalled();
  });

  it('is dead for a pid that is not a positive integer', async () => {
    await expect(judge({ pid: 0 })).resolves.toBe('dead');
    expect(kill).not.toHaveBeenCalled();
  });

  it('is dead for a state older than machine boot, without querying', async () => {
    const startedAt = new Date(Date.now() - os.uptime() * 1000 - 120_000).toISOString();

    await expect(judge({ startedAt })).resolves.toBe('dead');
    expect(exec).not.toHaveBeenCalled();
  });

  it('is dead when the process exits during the query', async () => {
    setPlatform('darwin');
    vi.mocked(exec).mockResolvedValue({ code: 1, stdout: '', stderr: '' });
    kill.mockReturnValueOnce(true).mockImplementation(() => {
      throw errno('ESRCH');
    });

    await expect(judge()).resolves.toBe('dead');
  });

  describe.each(['linux', 'darwin', 'win32'] as const)('on %s', (platform) => {
    it('recognises the daemon of this state file', async () => {
      answer(platform, daemonArgv(stateFile));

      await expect(judge()).resolves.toBe('daemon');
    });

    it('is foreign for a command line without the script', async () => {
      answer(platform, ['sleep', '300']);

      await expect(judge()).resolves.toBe('foreign');
    });

    it.each([
      ['an editor opening the script', () => ['vim', SCRIPT]],
      ['another command with this --state-file', () => ['tool', SCRIPT, '--state-file', stateFile]],
      ['a non-numeric port', () => ['tool', SCRIPT, '--port', 'x', '--state-file', stateFile]],
    ])('is foreign for %s', async (_name, argv) => {
      answer(platform, argv());

      await expect(judge()).resolves.toBe('foreign');
    });

    it('is foreign for a daemon of another existing state file', async () => {
      answer(platform, daemonArgv(otherFile));

      await expect(judge()).resolves.toBe('foreign');
    });
  });

  it('queries each system its own way', async () => {
    answer('linux', daemonArgv(stateFile));
    await judge();
    expect(readFile).toHaveBeenCalledWith(`/proc/${PID}/cmdline`, 'utf-8');
    expect(exec).not.toHaveBeenCalled();

    answer('darwin', daemonArgv(stateFile));
    await judge();
    expect(exec).toHaveBeenLastCalledWith(
      'ps',
      ['-ww', '-o', 'command=', '-p', String(PID)],
      expect.objectContaining({ shell: false, timeout: 1000 })
    );

    answer('win32', daemonArgv(stateFile));
    await judge();
    expect(exec).toHaveBeenLastCalledWith(
      expect.stringMatching(/System32.+powershell\.exe$/),
      expect.arrayContaining([expect.stringContaining(`'ProcessId = ${PID}'`)]),
      { shell: false, timeout: 10000 }
    );
  });

  it.each([
    ['darwin', '/Users/a b/Library/Application Support/npm/bin/codebase-memory-ui-daemon.js'],
    ['win32', 'C:\\Program Files\\nodejs\\bin\\codebase-memory-ui-daemon.js'],
  ] as const)('recognises a %s daemon installed under a spaced path', async (platform, script) => {
    answer(platform, daemonArgv(stateFile, script));

    await expect(judge()).resolves.toBe('daemon');
  });

  it('recognises another spelling of the state file', async () => {
    const spelling = join(dir, 'link', 'codebase memory ui.json');
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(stat).mockImplementationOnce((() => real.stat(stateFile, { bigint: true })) as never);
    answer('linux', daemonArgv(spelling));

    await expect(judge()).resolves.toBe('daemon');
    expect(stat).toHaveBeenCalledWith(spelling, { bigint: true });
  });

  it('still queries a process that may not be signalled', async () => {
    kill.mockImplementation(() => {
      throw errno('EPERM');
    });
    answer('darwin', daemonArgv(stateFile));

    await expect(judge()).resolves.toBe('daemon');
  });

  it('cannot tell when the query rejects', async () => {
    setPlatform('darwin');
    vi.mocked(exec).mockRejectedValue(new Error('timed out'));

    await expect(judge()).resolves.toBe('unknown');
  });

  it.each([
    ['a non-zero code', 1, 'sleep 300'],
    ['empty output', 0, '\n'],
    ['a placeholder', 0, '(node)\n'],
  ])('cannot tell on %s', async (_name, code, stdout) => {
    setPlatform('darwin');
    vi.mocked(exec).mockResolvedValue({ code, stdout, stderr: '' });

    await expect(judge()).resolves.toBe('unknown');
  });

  it.each([
    ['a relative', ['--state-file', 'codebase-memory-ui.json']],
    ['an unresolvable', ['--state-file', '/no/such/dir/state.json']],
    ['a missing', ['--state-file']],
  ])('cannot tell for the daemon with %s --state-file value', async (_name, tail) => {
    answer('darwin', ['node', SCRIPT, '--port', '9749', ...tail]);

    await expect(judge()).resolves.toBe('unknown');
  });

  it('names the pid and the state file in the manual fix', () => {
    const message = unverifiedMessage(PID, '/x/state.json');

    expect(message).toContain(`pid ${PID}`);
    expect(message).toContain('/x/state.json');
  });
});
