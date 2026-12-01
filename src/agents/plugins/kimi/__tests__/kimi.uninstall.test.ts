import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const FAKE_HOME = '/fake-home-for-tests';

vi.mock('../../../../utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/exec.js')>();
  return { ...actual, exec: vi.fn() };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn() };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, realpath: vi.fn(), rm: vi.fn(), readdir: vi.fn() };
});
vi.mock('../../../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/paths.js')>();
  return { ...actual, resolveHomeDir: (p: string) => `${FAKE_HOME}/${p}` };
});

import { existsSync } from 'fs';
import { realpath, rm, readdir } from 'fs/promises';
import { exec } from '../../../../utils/exec.js';
import { KimiPlugin } from '../kimi.plugin.js';
import { KimiAcpPlugin } from '../kimi-acp.plugin.js';

// These fixtures use POSIX paths (/usr/local/lib/node_modules), so pin the platform:
// the code under test picks win32/posix branches from process.platform (CI runs on Windows too).
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function pinPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function mockEnv(whichPath: string, realTarget: string): void {
  vi.mocked(exec).mockImplementation(async (cmd: string, args: string[] = []) => {
    if (cmd === 'npm' && args[0] === 'uninstall') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'npm' && args[0] === 'prefix') return { code: 0, stdout: '/usr/local\n', stderr: '' };
    if (cmd === 'which') return { code: 0, stdout: `${whichPath}\n`, stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  });
  vi.mocked(realpath).mockImplementation((async (p: string) =>
    p === whichPath ? realTarget : p) as never);
}

function expectRmOnlyFake(): void {
  for (const call of vi.mocked(rm).mock.calls) {
    expect(String(call[0]).startsWith(FAKE_HOME) || String(call[0]).startsWith('/usr/local')).toBe(true);
  }
}

describe.each([
  ['kimi', KimiPlugin],
  ['kimi-acp', KimiAcpPlugin],
])('%s uninstall', (_name, Plugin) => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
  });

  beforeEach(() => {
    pinPlatform('linux');
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(rm).mockResolvedValue(undefined);
    vi.mocked(readdir).mockResolvedValue([] as never);
  });

  it('inherits the base uninstall check (rejects on leftover)', async () => {
    mockEnv('/usr/local/bin/kimi', '/usr/local/lib/node_modules/@moonshot-ai/kimi-code/bin/kimi');
    await expect(new Plugin().uninstall()).rejects.toThrow(/still present.*@moonshot-ai\/kimi-code/);
    expectRmOnlyFake();
  });

  it('resolves with only a native binary (foreign PATH match only warns)', async () => {
    const native = `${FAKE_HOME}/.kimi-code/bin/kimi`;
    vi.mocked(existsSync).mockImplementation(((p: string) => p === native) as never);
    mockEnv(native, native);
    await expect(new Plugin().uninstall()).resolves.not.toThrow();
    expect(vi.mocked(rm)).toHaveBeenCalledWith(native, { force: true });
    expectRmOnlyFake();
  });
});
