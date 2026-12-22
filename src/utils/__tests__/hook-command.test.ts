/**
 * Unit tests for the shared codemie hook-command resolver.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const IDENTITY_KEY = Symbol.for('codemie.install-identity');

/** Makes `stableEntry` the existing global entry of the install the code runs under. */
function setStableEntry(stableEntry: string): void {
  vi.doMock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), existsSync: () => true }));
  (globalThis as Record<symbol, unknown>)[IDENTITY_KEY] = {
    stableEntry,
    globalRoot: '/global',
    codeRoot: '/home/u/.codemie/versions/1.2.3/node_modules/@codemieai/code',
    version: '1.2.3',
    invokedAs: 'codemie',
  };
}

describe('hook-command resolver', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.doUnmock('fs');
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[IDENTITY_KEY];
  });

  it('resolveHookCommand replaces the leading codemie token, preserving args', async () => {
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(resolveHookCommand('codemie hook', '/usr/local/bin/codemie')).toBe('/usr/local/bin/codemie hook');
    expect(resolveHookCommand('codemie sound SessionStart', '/usr/local/bin/codemie')).toBe(
      '/usr/local/bin/codemie sound SessionStart',
    );
    expect(resolveHookCommand('codemie', '/usr/local/bin/codemie')).toBe('/usr/local/bin/codemie');
  });

  it('resolveHookCommand leaves non-codemie commands unchanged', async () => {
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(resolveHookCommand('echo hi', '/usr/local/bin/codemie')).toBe('echo hi');
    expect(resolveHookCommand('/usr/bin/env hook', '/usr/local/bin/codemie')).toBe('/usr/bin/env hook');
  });

  it('resolveHookCommand re-resolves an absolute codemie path whose file no longer exists (EPMCDME-15907)', async () => {
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(
      resolveHookCommand('C:/Users/u/AppData/Local/CodeMie/npm-prefix/codemie hook', 'C:/x/bin/codemie.cmd'),
    ).toBe('C:/x/bin/codemie.cmd hook');
  });

  it('resolveHookCommand adds/removes the PowerShell `& ` prefix on a quoted existing path', async () => {
    const p = 'C:/Users/u/CodeMie Connect/bin/codemie.cmd';
    vi.doMock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), existsSync: () => true }));
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(resolveHookCommand(`"${p}" hook`, `"${p}"`, true)).toBe(`& "${p}" hook`);
    expect(resolveHookCommand(`& "${p}" hook`, `"${p}"`, false)).toBe(`"${p}" hook`);
    vi.doUnmock('fs');
  });

  it('resolveHookCommand round-trips the `"node" "script.js"` form emitted by resolveBinary', async () => {
    const bin = '"C:/Program Files/nodejs/node.exe" "C:/app/bin/codemie.js"';
    vi.doMock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), existsSync: () => true }));
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(resolveHookCommand(`${bin} hook`, bin, true)).toBe(`& ${bin} hook`);
    expect(resolveHookCommand(`& ${bin} hook`, bin, false)).toBe(`${bin} hook`);
    vi.doUnmock('fs');
  });

  it('resolveHookCommand heals a stale .exe / .ps1 codemie path', async () => {
    const { resolveHookCommand } = await import('../hook-command.js');
    expect(resolveHookCommand('"C:/gone/codemie.exe" hook', 'C:/x/codemie.cmd')).toBe('C:/x/codemie.cmd hook');
    expect(resolveHookCommand('& "C:/gone/codemie.ps1" hook', 'C:/x/codemie.cmd')).toBe('C:/x/codemie.cmd hook');
  });

  it('rewriteHooksCommandTree pins quoted-path hooks to "shell": "powershell" only in powershell mode', async () => {
    const { rewriteHooksCommandTree } = await import('../hook-command.js');
    const bin = '"C:/Program Files/CodeMie/bin/codemie.cmd"';
    const make = () => ({ SessionStart: [{ hooks: [{ type: 'command', command: 'codemie hook' }] }] });
    const ps = make();
    expect(rewriteHooksCommandTree(ps, bin, true)).toBe(true);
    expect(ps.SessionStart[0].hooks[0]).toMatchObject({ command: `& ${bin} hook`, shell: 'powershell' });
    const sh = make();
    rewriteHooksCommandTree(sh, bin, false);
    expect(sh.SessionStart[0].hooks[0]).toEqual({ type: 'command', command: `${bin} hook` });
  });

  describe('win32 .cmd shim healing (EPMCDME-16975)', () => {
    const shim = 'C:/npm/codemie';
    const mockFs = (existing: string[]) =>
      vi.doMock('fs', async (orig) => ({
        ...(await orig<typeof import('fs')>()),
        existsSync: (p: string) => existing.includes(p),
      }));
    let platSpy: ReturnType<typeof vi.spyOn> | undefined;
    const setPlatform = (platform: NodeJS.Platform) => {
      platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    };
    afterEach(() => {
      platSpy?.mockRestore();
      vi.doUnmock('fs');
    });

    it('rewrites an extensionless shim to the .cmd shim beside it', async () => {
      mockFs([shim, `${shim}.cmd`]);
      setPlatform('win32');
      const { resolveHookCommand } = await import('../hook-command.js');
      expect(resolveHookCommand(`${shim} hook`, 'C:/x/codemie.cmd')).toBe(`${shim}.cmd hook`);
    });

    it('keeps the .cmd inside the quotes of a quoted head', async () => {
      const q = 'C:/Program Files/npm/codemie';
      mockFs([q, `${q}.cmd`]);
      setPlatform('win32');
      const { resolveHookCommand } = await import('../hook-command.js');
      expect(resolveHookCommand(`"${q}" hook`, 'C:/x/codemie.cmd')).toBe(`"${q}.cmd" hook`);
    });

    it('keeps the `& ` prefix and the powershell pin in powershell mode', async () => {
      const q = 'C:/Program Files/npm/codemie';
      mockFs([q, `${q}.cmd`]);
      setPlatform('win32');
      const { rewriteHooksCommandTree } = await import('../hook-command.js');
      const tree = { Stop: [{ hooks: [{ type: 'command', command: `"${q}" hook` }] }] };
      expect(rewriteHooksCommandTree(tree, 'C:/x/codemie.cmd', true)).toBe(true);
      expect(tree.Stop[0].hooks[0]).toMatchObject({ command: `& "${q}.cmd" hook`, shell: 'powershell' });
    });

    it('is idempotent on an already-.cmd command', async () => {
      mockFs([shim, `${shim}.cmd`]);
      setPlatform('win32');
      const { resolveHookCommand } = await import('../hook-command.js');
      expect(resolveHookCommand(`${shim}.cmd hook`, 'C:/x/codemie.cmd')).toBe(`${shim}.cmd hook`);
    });

    it('leaves the command unchanged when no .cmd sits beside the shim', async () => {
      mockFs([shim]);
      setPlatform('win32');
      const { resolveHookCommand } = await import('../hook-command.js');
      expect(resolveHookCommand(`${shim} hook`, 'C:/x/codemie.cmd')).toBe(`${shim} hook`);
    });

    it('leaves the command unchanged on non-win32', async () => {
      mockFs([shim, `${shim}.cmd`]);
      setPlatform('linux');
      const { resolveHookCommand } = await import('../hook-command.js');
      expect(resolveHookCommand(`${shim} hook`, '/x/codemie')).toBe(`${shim} hook`);
    });

    it('heals a Claude-shaped command without touching the existing pin', async () => {
      mockFs([shim, `${shim}.cmd`]);
      setPlatform('win32');
      const { rewriteHooksCommandTree } = await import('../hook-command.js');
      const tree = { Stop: [{ hooks: [{ type: 'command', command: `${shim} hook` }] }] };
      expect(rewriteHooksCommandTree(tree, 'C:/x/codemie.cmd', false)).toBe(true);
      expect(tree.Stop[0].hooks[0]).toEqual({ type: 'command', command: `${shim}.cmd hook` });
    });
  });

  it('resolveCodemieBinary prefers getCommandPath and quotes spaces', async () => {
    vi.doMock('../processes.js', () => ({ getCommandPath: vi.fn().mockResolvedValue('/opt/my apps/codemie') }));
    const { resolveCodemieBinary, resolveHookCommand } = await import('../hook-command.js');
    const bin = await resolveCodemieBinary();
    expect(bin).toBe('"/opt/my apps/codemie"');
    expect(resolveHookCommand('codemie hook', bin)).toBe('"/opt/my apps/codemie" hook');
  });

  describe('resolveCodemieBinary fallback to the stable entry', () => {
    const KEY = Symbol.for('codemie.install-identity');
    const globalRoot = '/global/lib/node_modules/@codemieai/code';

    beforeEach(() => {
      (globalThis as Record<symbol, unknown>)[KEY] = {
        stableEntry: `${globalRoot}/bin/codemie.js`,
        globalRoot,
        codeRoot: '/home/u/.codemie/versions/1.2.3/node_modules/@codemieai/code',
        version: '1.2.3',
        invokedAs: 'codemie-claude',
      };
    });
    afterEach(() => {
      delete (globalThis as Record<symbol, unknown>)[KEY];
    });

    const resolveWithArgv1 = async (argv1: string, entryExists = true): Promise<string> => {
      vi.doMock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), existsSync: () => entryExists }));
      vi.doMock('../processes.js', () => ({ getCommandPath: vi.fn().mockResolvedValue(null) }));
      const spy = vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', argv1]);
      try {
        const { resolveCodemieBinary } = await import('../hook-command.js');
        return await resolveCodemieBinary();
      } finally {
        vi.doUnmock('fs');
        spy.mockRestore();
      }
    };

    it.each([
      ['the CLI', '/home/u/.codemie/versions/1.2.3/node_modules/@codemieai/code/bin/codemie.js'],
      ['an agent bin', '/home/u/.codemie/versions/1.2.3/node_modules/@codemieai/code/bin/codemie-claude.js'],
      ['a test runner', 'vitest'],
    ])('is the global package entry, not the running script, when argv[1] is %s', async (_label, argv1) => {
      const entry = `${globalRoot}/bin/codemie.js`;
      // Windows shells cannot run a .js file by itself
      const expected = process.platform === 'win32' ? `"${process.execPath.replace(/\\/g, '/')}" "${entry}"` : entry;
      expect(await resolveWithArgv1(argv1)).toBe(expected);
    });

    it('is the bare name when the global package is gone', async () => {
      expect(await resolveWithArgv1('vitest', false)).toBe('codemie');
    });
  });

  it('resolveCodemieBinary never throws — falls back when getCommandPath is unavailable/throws', async () => {
    // Simulates an incomplete mock or a resolver failure: must degrade, not crash.
    vi.doMock('../processes.js', () => ({}));
    setStableEntry('/home/u/.npm/bin/codemie');
    const { resolveCodemieBinary } = await import('../hook-command.js');
    await expect(resolveCodemieBinary()).resolves.toBe('/home/u/.npm/bin/codemie');
  });

  it('resolveCodemieBinary: on Windows, the stable-entry fallback is prefixed with node and uses forward slashes', async () => {
    vi.doMock('../processes.js', () => ({
      getCommandPath: vi.fn(async (c: string) => (c === 'git' ? 'C:/Git/cmd/git.exe' : null)),
    }));
    setStableEntry('C:\\Users\\u\\app\\codemie.js');
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const execSpy = vi.spyOn(process, 'execPath', 'get').mockReturnValue('C:\\Program Files\\nodejs\\node.exe');
    const { resolveCodemieBinary, resolveHookCommand } = await import('../hook-command.js');
    const bin = await resolveCodemieBinary();
    // Backslashes are converted to forward slashes so bash (Git Bash / WSL) can execute the path.
    expect(bin).toBe('"C:/Program Files/nodejs/node.exe" "C:/Users/u/app/codemie.js"');
    expect(resolveHookCommand('codemie hook', bin)).toBe(
      '"C:/Program Files/nodejs/node.exe" "C:/Users/u/app/codemie.js" hook',
    );
    platSpy.mockRestore();
    execSpy.mockRestore();
  });

  it('resolveCodemieBinary: on Windows, getCommandPath result with backslashes is converted to forward slashes', async () => {
    vi.doMock('../processes.js', () => ({
      getCommandPath: vi.fn().mockResolvedValue('C:\\Users\\u\\AppData\\Local\\CodeMie\\bin\\codemie.cmd'),
    }));
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const { resolveCodemieBinary } = await import('../hook-command.js');
    expect(await resolveCodemieBinary()).toBe('C:/Users/u/AppData/Local/CodeMie/bin/codemie.cmd');
    platSpy.mockRestore();
  });

  it('resolveCodemieBinary: on Windows, getCommandPath result with spaces and backslashes is quoted with forward slashes', async () => {
    vi.doMock('../processes.js', () => ({
      getCommandPath: vi.fn().mockResolvedValue('C:\\Program Files\\CodeMie\\bin\\codemie.cmd'),
    }));
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const { resolveCodemieBinary } = await import('../hook-command.js');
    expect(await resolveCodemieBinary()).toBe('"C:/Program Files/CodeMie/bin/codemie.cmd"');
    platSpy.mockRestore();
  });

  it('resolveCodemieBinary: on non-Windows, the stable-entry fallback stays a bare path (shebang-executable)', async () => {
    vi.doMock('../processes.js', () => ({ getCommandPath: vi.fn().mockResolvedValue(null) }));
    setStableEntry('/home/u/app/codemie.js');
    const platSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const { resolveCodemieBinary } = await import('../hook-command.js');
    expect(await resolveCodemieBinary()).toBe('/home/u/app/codemie.js');
    platSpy.mockRestore();
  });

  it('rewriteHooksCommandTree rewrites every command and reports change', async () => {
    const { rewriteHooksCommandTree } = await import('../hook-command.js');
    const hooks = {
      SessionStart: [
        {
          hooks: [
            { type: 'command', command: 'codemie hook' },
            { type: 'command', command: 'codemie sound SessionStart' },
          ],
        },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'codemie hook' }] }],
    };
    const changed = rewriteHooksCommandTree(hooks, '/abs/codemie');
    expect(changed).toBe(true);
    expect(hooks.SessionStart[0].hooks[0].command).toBe('/abs/codemie hook');
    expect(hooks.SessionStart[0].hooks[1].command).toBe('/abs/codemie sound SessionStart');
    expect(hooks.Stop[0].hooks[0].command).toBe('/abs/codemie hook');
  });

  it('rewriteHooksCommandTree returns false when nothing matches', async () => {
    const { rewriteHooksCommandTree } = await import('../hook-command.js');
    const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] };
    expect(rewriteHooksCommandTree(hooks, '/abs/codemie')).toBe(false);
    expect(rewriteHooksCommandTree(null, '/abs/codemie')).toBe(false);
  });
});
