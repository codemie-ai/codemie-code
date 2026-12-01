import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// processes.ts stays REAL here: only the exec primitive and fs realpath are mocked.
vi.mock('../../../utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/exec.js')>();
  return { ...actual, exec: vi.fn() };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, realpath: vi.fn() };
});

vi.mock('../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setSessionId: vi.fn(),
    setAgentName: vi.fn(),
    setProfileName: vi.fn(),
  },
}));

import { realpath } from 'fs/promises';
import { exec } from '../../../utils/exec.js';
import { logger } from '../../../utils/logger.js';
import { BaseAgentAdapter } from '../BaseAgentAdapter.js';
import type { AgentMetadata } from '../types.js';

// These fixtures use POSIX paths (/usr/local/lib/node_modules), so pin the platform:
// the code under test picks win32/posix branches from process.platform (CI runs on Windows too).
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function pinPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

class TestAdapter extends BaseAgentAdapter {
  constructor(metadata: AgentMetadata) {
    super(metadata);
  }
  async run(): Promise<void> {}
}

const PREFIX = '/usr/local';
const SHIM = '/usr/local/bin/opencode';
const TARGET = '/usr/local/lib/node_modules/@opencode/cli/bin/opencode';

function metadata(): AgentMetadata {
  return {
    name: 'opencode',
    displayName: 'OpenCode',
    description: 'test',
    npmPackage: 'opencode-ai',
    cliCommand: 'opencode',
    envMapping: {},
    supportedProviders: ['openai'],
  };
}

describe('BaseAgentAdapter.uninstall', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
  });

  beforeEach(() => {
    pinPlatform('linux');
    vi.clearAllMocks();
    vi.mocked(exec).mockReset();
    vi.mocked(realpath).mockReset();
    vi.mocked(exec).mockImplementation(async (cmd: string, args: string[] = []) => {
      if (cmd === 'npm' && args[0] === 'ls') return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'list') return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'uninstall') return { code: 0, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'prefix') return { code: 0, stdout: `${PREFIX}\n`, stderr: '' };
      if (cmd === 'which') return { code: 0, stdout: `${SHIM}\n`, stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    });
    vi.mocked(realpath).mockImplementation((async (p: string) => {
      if (p === SHIM) return TARGET;
      return p;
    }) as never);
  });

  it("AC1: only @opencode/cli in prefix: uninstall rejects, names the path, package and 'npm uninstall -g' hint", async () => {
    const adapter = new TestAdapter(metadata());

    const error = await adapter.uninstall().then(
      () => null,
      (e: unknown) => e as Error
    );

    expect(error).not.toBeNull();
    expect(error?.message).toContain(TARGET);
    expect(error?.message).toContain('@opencode/cli');
    expect(error?.message).toContain('npm uninstall -g');
  });

  function npmState(present: boolean, whichOut: string): void {
    vi.mocked(exec).mockImplementation(async (cmd: string, args: string[] = []) => {
      if (cmd === 'npm' && args[0] === 'list') {
        return present ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'uninstall') return { code: 0, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'prefix') return { code: 0, stdout: `${PREFIX}\n`, stderr: '' };
      if (cmd === 'which') {
        return whichOut ? { code: 0, stdout: whichOut, stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    });
  }

  it('AC2: removed, nothing on PATH -> resolves {removed:true}, no success log', async () => {
    npmState(true, '');
    const adapter = new TestAdapter(metadata());
    await expect(adapter.uninstall()).resolves.toEqual({ removed: true, foreign: [] });
    expect(logger.success).not.toHaveBeenCalled();
  });

  it('AC3: foreign opencode only -> resolves, warn names the path', async () => {
    const foreign = '/opt/homebrew/Cellar/opencode/1.0/bin/opencode';
    npmState(true, '/opt/homebrew/bin/opencode\n');
    vi.mocked(realpath).mockImplementation((async (p: string) =>
      p === '/opt/homebrew/bin/opencode' ? foreign : p) as never);
    const adapter = new TestAdapter(metadata());
    await expect(adapter.uninstall()).resolves.toEqual({ removed: true, foreign: [foreign] });
    expect(vi.mocked(logger.warn).mock.calls.some(c => String(c[0]).includes(foreign))).toBe(true);
  });

  it('AC4: removed:false, nothing on PATH -> {removed:false}', async () => {
    npmState(false, '');
    const adapter = new TestAdapter(metadata());
    await expect(adapter.uninstall()).resolves.toEqual({ removed: false, foreign: [] });
  });

  it('AC10: removed:false + foreign -> {removed:false, foreign:[path]}', async () => {
    const foreign = '/opt/homebrew/Cellar/opencode/1.0/bin/opencode';
    npmState(false, '/opt/homebrew/bin/opencode\n');
    vi.mocked(realpath).mockImplementation((async (p: string) =>
      p === '/opt/homebrew/bin/opencode' ? foreign : p) as never);
    const adapter = new TestAdapter(metadata());
    await expect(adapter.uninstall()).resolves.toEqual({ removed: false, foreign: [foreign] });
  });

  it('AC6: unanswered PATH lookup -> warn, no throw', async () => {
    vi.mocked(exec).mockImplementation(async (cmd: string, args: string[] = []) => {
      if (cmd === 'which') throw new Error('spawn which ENOENT');
      if (cmd === 'npm' && args[0] === 'list') return { code: 0, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'prefix') return { code: 0, stdout: `${PREFIX}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const adapter = new TestAdapter(metadata());
    await expect(adapter.uninstall()).resolves.toEqual({ removed: true, foreign: [] });
    expect(vi.mocked(logger.warn).mock.calls.some(c => String(c[0]).includes('Could not verify'))).toBe(true);
  });
});
