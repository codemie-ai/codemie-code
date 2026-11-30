import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../exec.js')>();
  return { ...actual, exec: vi.fn() };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, realpath: vi.fn() };
});
vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { realpath } from 'fs/promises';
import { exec } from '../exec.js';
import { logger } from '../logger.js';
import { getAllCommandMatches } from '../processes.js';
import { classifyLeftovers, formatLeftoverHint } from '../uninstall-leftovers.js';

const execMock = vi.mocked(exec);
const realpathMock = vi.mocked(realpath);

function whichReturns(stdout: string): void {
  execMock.mockResolvedValue({ code: 0, stdout, stderr: '' });
}
function links(map: Record<string, string | Error>): void {
  realpathMock.mockImplementation((async (p: string) => {
    const v = map[p] ?? p;
    if (v instanceof Error) throw v;
    return v;
  }) as never);
}

describe('getAllCommandMatches', () => {
  beforeEach(() => {
    execMock.mockReset();
  });

  it('which -a exit 1 + empty output -> answered, []', async () => {
    execMock.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
    await expect(getAllCommandMatches('opencode', 'darwin')).resolves.toEqual({
      status: 'answered', matches: [], degraded: false,
    });
    expect(execMock).toHaveBeenCalledTimes(1);
  });

  it('which -a option error -> falls back to plain which, degraded', async () => {
    execMock
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'which: illegal option -- a\nusage: which [-s] program' })
      .mockResolvedValueOnce({ code: 0, stdout: '/a/opencode\n', stderr: '' });
    await expect(getAllCommandMatches('opencode', 'linux')).resolves.toEqual({
      status: 'answered', matches: ['/a/opencode'], degraded: true,
    });
    expect(execMock).toHaveBeenLastCalledWith('which', ['opencode']);
  });

  it('which -a throws and plain which throws -> unanswered', async () => {
    execMock.mockImplementation(async () => { throw new Error('lookup failed'); });
    const r = await getAllCommandMatches('opencode', 'linux');
    expect(r).toEqual({ status: 'unanswered' });
    expect(execMock).toHaveBeenCalledTimes(2);
  });

  it('win32 lists every where.exe line', async () => {
    whichReturns('C:\\a\\opencode.cmd\r\nC:\\b\\opencode.cmd\r\n');
    const r = await getAllCommandMatches('opencode', 'win32');
    expect(r).toEqual({ status: 'answered', matches: ['C:\\a\\opencode.cmd', 'C:\\b\\opencode.cmd'], degraded: false });
    expect(execMock.mock.calls[0][1]).toEqual(['$PATH:opencode']);
  });
});

describe('classifyLeftovers', () => {
  beforeEach(() => {
    execMock.mockReset();
    realpathMock.mockReset();
    vi.mocked(logger.warn).mockClear();
  });

  it('match resolving into <prefix>/lib/node_modules/@opencode/cli is left behind', async () => {
    whichReturns('/usr/local/bin/opencode\n');
    const target = '/usr/local/lib/node_modules/@opencode/cli/bin/opencode';
    links({ '/usr/local/bin/opencode': target });
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: '/usr/local' });
    expect(r).toEqual({ leftBehind: [{ path: target, packageName: '@opencode/cli' }], foreign: [], unverified: false });
  });

  it('prefix /var/x vs match under /private/var/x/lib/node_modules is left behind', async () => {
    whichReturns('/var/x/bin/opencode\n');
    const target = '/private/var/x/lib/node_modules/opencode-ai/bin/opencode';
    links({ '/var/x': '/private/var/x', '/var/x/lib/node_modules': '/private/var/x/lib/node_modules', '/var/x/bin/opencode': target });
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: '/var/x' });
    expect(r.leftBehind).toEqual([{ path: target, packageName: 'opencode-ai' }]);
  });

  it('two PATH entries resolving to the same realpath are reported once', async () => {
    whichReturns('/p/bin/opencode\n/q/opencode\n');
    const target = '/p/lib/node_modules/@opencode/cli/bin/opencode';
    links({ '/p/bin/opencode': target, '/q/opencode': target });
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: '/p' });
    expect(r.leftBehind).toHaveLength(1);
  });

  it('broken symlink: realpath rejects -> foreign, warn called, resolves', async () => {
    whichReturns('/z/opencode\n');
    links({ '/z/opencode': new Error('ENOENT') });
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: '/p' });
    expect(r).toEqual({ leftBehind: [], foreign: ['/z/opencode'], unverified: false });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('symlink into /opt/homebrew/Cellar under shared prefix is foreign (AC11)', async () => {
    whichReturns('/opt/homebrew/bin/opencode\n');
    links({ '/opt/homebrew/bin/opencode': '/opt/homebrew/Cellar/opencode/1.0/bin/opencode' });
    const r = await classifyLeftovers('opencode', { platform: 'darwin', prefix: '/opt/homebrew' });
    expect(r.leftBehind).toEqual([]);
    expect(r.foreign).toEqual(['/opt/homebrew/Cellar/opencode/1.0/bin/opencode']);
  });

  it('win32: .cmd in bin dir without node_modules segment is left behind, packageName undefined', async () => {
    whichReturns('C:\\npm\\opencode.cmd\r\n');
    links({});
    const r = await classifyLeftovers('opencode', { platform: 'win32', prefix: 'C:\\npm' });
    expect(r.leftBehind).toEqual([{ path: 'C:\\npm\\opencode.cmd', packageName: undefined }]);
  });

  it('null prefix: all foreign, no throw', async () => {
    whichReturns('/a/opencode\n');
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: null });
    expect(r).toEqual({ leftBehind: [], foreign: ['/a/opencode'], unverified: false });
  });

  it('unanswered -> unverified', async () => {
    execMock.mockImplementation(() => Promise.reject(new Error('boom')));
    const r = await classifyLeftovers('opencode', { platform: 'linux', prefix: '/p' });
    expect(r).toEqual({ leftBehind: [], foreign: [], unverified: true });
  });
});

describe('formatLeftoverHint', () => {
  const report = (packageName?: string) => ({
    leftBehind: [{ path: '/p/lib/node_modules/@opencode/cli/bin/opencode', packageName }],
    foreign: [], unverified: false,
  });

  it('scoped name with --prefix', () => {
    expect(formatLeftoverHint(report('@opencode/cli'), '/p', false))
      .toBe('Remove it manually: npm uninstall -g --prefix /p @opencode/cli');
  });
  it('global prefix without --prefix', () => {
    expect(formatLeftoverHint(report('@opencode/cli'), '/p', true))
      .toBe('Remove it manually: npm uninstall -g @opencode/cli');
  });
  it('generic when no package name', () => {
    const hint = formatLeftoverHint(report(undefined), '/p', false);
    expect(hint).toContain('npm uninstall -g --prefix /p <package>');
    expect(hint).toContain('/p/lib/node_modules/@opencode/cli/bin/opencode');
  });
});
