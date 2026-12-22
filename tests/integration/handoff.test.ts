/**
 * bin/handoff.js: the frozen, node:-only code every global bin entry runs first (EPMCDME-19526).
 *
 * The hand-off imports the active version folder in the same process only when the pointer is
 * bound to this global install; every other case runs the global copy. Each test builds a fake
 * global package (a copy of bin/handoff.js plus a package.json) and a fake version folder under a
 * temporary CODEMIE_HOME, then imports the copy directly. No build is needed, except for the
 * end-to-end tests at the bottom that hand a real stub off to a version folder running dist/.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  closeSync,
  openSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HANDOFF_SRC = join(REPO_ROOT, 'bin', 'handoff.js');
const IDENTITY_KEY = Symbol.for('codemie.install-identity');
const PROBE_KEY = '__codemieHandoffProbe';

/**
 * True for root and in an elevated Windows process (GitHub's Windows runners are elevated): the
 * hand-off then runs the global copy by design, so tests that need a real hand-off skip.
 */
function isElevated(): boolean {
  if (process.platform !== 'win32') return process.geteuid?.() === 0;
  try {
    closeSync(openSync('\\\\.\\PHYSICALDRIVE0', 'r'));
    return true;
  } catch (error) {
    return !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}
const ELEVATED = isElevated();

const GLOBAL_VERSION = '1.0.0';
const ACTIVE_VERSION = '2.0.0';

interface Identity {
  stableEntry: string;
  globalRoot: string;
  codeRoot: string;
  version: string;
  invokedAs: string;
}

interface Probe {
  file: string;
  identity: Identity | undefined;
}

type Globals = Record<string | symbol, unknown>;

/** A version-folder entry that records which file ran and the identity it saw. */
const PROBE_SOURCE = `globalThis.${PROBE_KEY} = { file: import.meta.url, identity: globalThis[Symbol.for('codemie.install-identity')] };\n`;

interface Fixture {
  root: string;
  home: string;
  globalDir: string;
  versionsRoot: string;
  /** Version folder `versions/<v>`: holds the leases and is the ownership check target. */
  folder: string;
  /** Package root `versions/<v>/node_modules/@codemieai/code`: package.json, bin/, dist/. */
  pkgRoot: string;
  writePointer(pointer: Record<string, unknown> | string): void;
  writeEntry(name: string, source?: string): void;
  load(): Promise<{ handoff: (name: string) => Promise<boolean> }>;
}

function createFixture(): Fixture {
  // The native form: on Windows vitest imports handoff.js under it, and a temp folder can have a short name too
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codemie-handoff-')));
  const home = join(root, 'home');
  const globalDir = join(root, 'global');
  const versionsRoot = join(home, 'versions');
  const folder = join(versionsRoot, ACTIVE_VERSION);
  const pkgRoot = join(folder, 'node_modules', '@codemieai', 'code');

  mkdirSync(join(globalDir, 'bin'), { recursive: true });
  writeFileSync(join(globalDir, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: GLOBAL_VERSION }));
  copyFileSync(HANDOFF_SRC, join(globalDir, 'bin', 'handoff.js'));

  mkdirSync(join(pkgRoot, 'bin'), { recursive: true });
  const bin: Record<string, string> = {
    codemie: './bin/codemie.js',
    'codemie-claude': './bin/codemie-claude.js',
  };
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: ACTIVE_VERSION, bin }));

  const fixture: Fixture = {
    root,
    home,
    globalDir,
    versionsRoot,
    folder,
    pkgRoot,
    writePointer(pointer) {
      writeFileSync(join(versionsRoot, 'active.json'), typeof pointer === 'string' ? pointer : JSON.stringify(pointer));
    },
    writeEntry(name, source = PROBE_SOURCE) {
      writeFileSync(join(pkgRoot, 'bin', `${name}.js`), source);
    },
    async load() {
      return import(pathToFileURL(join(globalDir, 'bin', 'handoff.js')).href);
    },
  };

  fixture.writePointer({ schema: 1, version: ACTIVE_VERSION, globalDir, installedOver: GLOBAL_VERSION });
  fixture.writeEntry('codemie');
  fixture.writeEntry('codemie-claude');
  return fixture;
}

function probe(): Probe | undefined {
  return (globalThis as Globals)[PROBE_KEY] as Probe | undefined;
}

describe('bin/handoff.js', () => {
  let fx: Fixture;
  const savedHome = process.env.CODEMIE_HOME;

  const realOpenSync = fs.openSync;

  beforeEach(() => {
    fx = createFixture();
    process.env.CODEMIE_HOME = fx.home;
    if (ELEVATED) {
      // Let the in-process tests see a process that is not elevated
      fs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        if (String(p).toUpperCase().includes('PHYSICALDRIVE')) throw Object.assign(new Error('denied'), { code: 'EPERM' });
        return (realOpenSync as (...a: unknown[]) => number)(p, ...rest);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
    }
  });

  afterEach(() => {
    if (fs.openSync !== realOpenSync) {
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
    }
    vi.restoreAllMocks();
    delete (globalThis as Globals)[IDENTITY_KEY];
    delete (globalThis as Globals)[Symbol.for('codemie.version-code-started')];
    delete (globalThis as Globals)[PROBE_KEY];
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    rmSync(fx.root, { recursive: true, force: true });
  });

  // Root never hands off; the elevated Windows token is faked away above, root cannot be: the folder's owner must match
  describe.skipIf(process.geteuid?.() === 0)('happy path', () => {
    it('imports the active folder entry of the same name and returns true', async () => {
      const { handoff } = await fx.load();

      await expect(handoff('codemie-claude')).resolves.toBe(true);
      expect(probe()?.file).toBe(pathToFileURL(join(fx.pkgRoot, 'bin', 'codemie-claude.js')).href);
    });

    it('sets the install identity before the version code runs', async () => {
      const { handoff } = await fx.load();

      await handoff('codemie-claude');

      expect(probe()?.identity).toEqual({
        stableEntry: join(fx.globalDir, 'bin', 'codemie.js'),
        globalRoot: fx.globalDir,
        codeRoot: fx.pkgRoot,
        version: ACTIVE_VERSION,
        invokedAs: 'codemie-claude',
      });
    });

    it('writes a lease for this process in the version folder', async () => {
      const { handoff } = await fx.load();

      await handoff('codemie');

      expect(existsSync(join(fx.folder, '.leases', String(process.pid)))).toBe(true);
    });

    it('runs the active codemie with invokedAs = name when the version does not ship the name', async () => {
      const { handoff } = await fx.load();

      await expect(handoff('codemie-gemini')).resolves.toBe(true);
      expect(probe()?.file).toBe(pathToFileURL(join(fx.pkgRoot, 'bin', 'codemie.js')).href);
      expect(probe()?.identity?.invokedAs).toBe('codemie-gemini');
    });

    it('resolves the entry through the version package.json bin map', async () => {
      const pkg = JSON.parse(readFileSync(join(fx.pkgRoot, 'package.json'), 'utf-8'));
      pkg.bin['codemie-code'] = './bin/agent-executor.js';
      writeFileSync(join(fx.pkgRoot, 'package.json'), JSON.stringify(pkg));
      fx.writeEntry('agent-executor');
      const { handoff } = await fx.load();

      await expect(handoff('codemie-code')).resolves.toBe(true);
      expect(probe()?.file).toBe(pathToFileURL(join(fx.pkgRoot, 'bin', 'agent-executor.js')).href);
    });

    it('lets an error thrown by the version code propagate (the command already started there)', async () => {
      fx.writeEntry('codemie-claude', 'throw new Error("boom from version");\n');
      const { handoff } = await fx.load();

      await expect(handoff('codemie-claude')).rejects.toThrow('boom from version');
    });

    it.skipIf(ELEVATED)('removes the lease when the process exits', () => {
      const url = pathToFileURL(join(fx.globalDir, 'bin', 'handoff.js')).href;
      const res = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `const { handoff } = await import(${JSON.stringify(url)}); console.log(String(await handoff('codemie')));`],
        { env: { ...process.env, CODEMIE_HOME: fx.home }, encoding: 'utf-8' },
      );

      expect(res.stdout.trim()).toBe('true');
      const leases = join(fx.folder, '.leases');
      expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
    });
  });

  describe('falls back to the global copy', () => {
    async function expectFallback(name = 'codemie-claude'): Promise<void> {
      const { handoff } = await fx.load();
      await expect(handoff(name)).resolves.toBe(false);
      expect(probe()).toBeUndefined();
      expect((globalThis as Globals)[IDENTITY_KEY]).toBeUndefined();
      expect(existsSync(join(fx.folder, '.leases', String(process.pid)))).toBe(false);
    }

    it('when there is no pointer', async () => {
      rmSync(join(fx.versionsRoot, 'active.json'));
      await expectFallback();
    });

    it('when the pointer is malformed JSON', async () => {
      fx.writePointer('{not json');
      await expectFallback();
    });

    it('when the pointer has an unknown schema', async () => {
      fx.writePointer({ schema: 2, version: ACTIVE_VERSION, globalDir: fx.globalDir, installedOver: GLOBAL_VERSION });
      await expectFallback();
    });

    it('when the pointer version is not a semver segment', async () => {
      fx.writePointer({ schema: 1, version: '../2.0.0', globalDir: fx.globalDir, installedOver: GLOBAL_VERSION });
      await expectFallback();
    });

    it('when globalDir is another install', async () => {
      const other = join(fx.root, 'other-global');
      mkdirSync(other);
      fx.writePointer({ schema: 1, version: ACTIVE_VERSION, globalDir: other, installedOver: GLOBAL_VERSION });
      await expectFallback();
    });

    it('when a Connect marker sits beside the global package', async () => {
      writeFileSync(join(fx.globalDir, 'codemie-connect.json'), '{}');
      await expectFallback();
    });

    it.skipIf(process.platform === 'win32')('when the process runs as root', async () => {
      vi.spyOn(process, 'geteuid').mockReturnValue(0);
      await expectFallback();
    });

    it.skipIf(process.platform === 'win32')('when the version folder is owned by another user', async () => {
      const real = process.geteuid!();
      vi.spyOn(process, 'geteuid').mockReturnValue(real + 1);
      await expectFallback();
    });

    it('when the version folder is missing', async () => {
      rmSync(fx.folder, { recursive: true });
      await expectFallback();
    });

    it('when the package root is missing from the version folder', async () => {
      rmSync(join(fx.folder, 'node_modules'), { recursive: true });
      await expectFallback();
    });

    it('when the package root has no package.json', async () => {
      rmSync(join(fx.pkgRoot, 'package.json'));
      await expectFallback();
    });

    it('when the package root package.json is another version', async () => {
      writeFileSync(join(fx.pkgRoot, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: '3.0.0', bin: { codemie: './bin/codemie.js' } }));
      await expectFallback();
    });

    it('when the package root has no bin/codemie.js', async () => {
      rmSync(join(fx.pkgRoot, 'bin', 'codemie.js'));
      await expectFallback('codemie');
    });

    it('when neither the name nor codemie exists in the package root', async () => {
      rmSync(join(fx.pkgRoot, 'bin', 'codemie.js'));
      await expectFallback('codemie-gemini');
    });

    // bin/codemie.js is intact in the next cases: running it would call the command retired.
    it('when the version declares the name but its file is missing', async () => {
      rmSync(join(fx.pkgRoot, 'bin', 'codemie-claude.js'));
      await expectFallback();
    });

    it('when a bin entry points outside the package root', async () => {
      // Inside the version folder but outside the package root.
      writeFileSync(join(fx.folder, 'evil.js'), PROBE_SOURCE);
      const pkg = JSON.parse(readFileSync(join(fx.pkgRoot, 'package.json'), 'utf-8'));
      pkg.bin['codemie-claude'] = '../../../evil.js';
      writeFileSync(join(fx.pkgRoot, 'package.json'), JSON.stringify(pkg));
      await expectFallback();
    });

    it('when installedOver differs from the global package version', async () => {
      fx.writePointer({ schema: 1, version: ACTIVE_VERSION, globalDir: fx.globalDir, installedOver: '0.9.0' });
      await expectFallback();
    });

    it('when the identity symbol is already set (re-entry guard)', async () => {
      const preset = { stableEntry: 'x', globalRoot: 'x', codeRoot: 'x', version: 'x', invokedAs: 'x' };
      (globalThis as Globals)[IDENTITY_KEY] = preset;
      const { handoff } = await fx.load();

      await expect(handoff('codemie-claude')).resolves.toBe(false);
      expect(probe()).toBeUndefined();
      expect((globalThis as Globals)[IDENTITY_KEY]).toBe(preset);
    });
  });

  describe('in a separate node process', () => {
    /** Runs `handoff(name)` in plain node after `prelude`; prints its result or the thrown error code. */
    function runHandoff(name: string, prelude = ''): string {
      const url = pathToFileURL(join(fx.globalDir, 'bin', 'handoff.js')).href;
      const script =
        `${prelude}\n` +
        `const { handoff } = await import(${JSON.stringify(url)});\n` +
        `try { console.log(String(await handoff(${JSON.stringify(name)}))); }\n` +
        `catch (e) { console.log('threw:' + (e && e.code ? e.code : e)); }\n` +
        `console.log('identity:' + (globalThis[Symbol.for('codemie.install-identity')] === undefined ? 'unset' : 'set'));`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, CODEMIE_HOME: fx.home },
        encoding: 'utf-8',
      });
      return res.stdout.trim();
    }

    it.skipIf(ELEVATED)('runs the global copy when the version entry cannot link (a module is missing)', () => {
      fx.writeEntry('codemie-claude', `import './missing-module.js';\n${PROBE_SOURCE}`);

      expect(runHandoff('codemie-claude').split('\n')).toEqual(['false', 'identity:unset']);
    });

    it.skipIf(ELEVATED)('lets a missing module raised after the version code started propagate', () => {
      fx.writeEntry(
        'codemie-claude',
        `globalThis[Symbol.for('codemie.version-code-started')] = true;\nawait import('./missing-module.js');\n`,
      );

      expect(runHandoff('codemie-claude').split('\n')[0]).toBe('threw:ERR_MODULE_NOT_FOUND');
    });

    it.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)('runs the global copy when the version entry cannot be read', () => {
      chmodSync(join(fx.pkgRoot, 'bin', 'codemie-claude.js'), 0o000);

      expect(runHandoff('codemie-claude').split('\n')).toEqual(['false', 'identity:unset']);
    });

    it.skipIf(ELEVATED)('runs the global copy when a CommonJS dependency is missing', () => {
      writeFileSync(join(fx.pkgRoot, 'bin', 'dep.cjs'), `require('./missing-dep.cjs');\n`);
      fx.writeEntry('codemie-claude', `import './dep.cjs';\n${PROBE_SOURCE}`);

      expect(runHandoff('codemie-claude').split('\n')).toEqual(['false', 'identity:unset']);
    });

    it.skipIf(ELEVATED).each(['EACCES', 'EPERM', 'EBUSY', 'MODULE_NOT_FOUND'])(
      'treats %s as a load failure only until the version code starts',
      code => {
        const fail = `throw Object.assign(new Error('failed'), { code: '${code}' });\n`;
        fx.writeEntry('codemie-claude', fail);
        expect(runHandoff('codemie-claude').split('\n')).toEqual(['false', 'identity:unset']);

        fx.writeEntry('codemie-claude', `globalThis[Symbol.for('codemie.version-code-started')] = true;\n${fail}`);
        expect(runHandoff('codemie-claude').split('\n')[0]).toBe(`threw:${code}`);
      },
    );

    it('runs the global copy in an elevated Windows process', () => {
      const prelude =
        `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n` +
        `Object.defineProperty(process, 'platform', { value: 'win32' });\n` +
        `const realOpen = fs.openSync;\n` +
        `fs.openSync = (p, ...rest) => (String(p).toUpperCase().includes('PHYSICALDRIVE') ? 99 : realOpen(p, ...rest));\n` +
        `const realClose = fs.closeSync;\n` +
        `fs.closeSync = (fd) => (fd === 99 ? undefined : realClose(fd));\n` +
        `syncBuiltinESMExports();`;

      expect(runHandoff('codemie-claude', prelude).split('\n')[0]).toBe('false');
    });

    it('runs the global copy in a Windows process that cannot tell whether it is elevated', () => {
      const prelude =
        `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n` +
        `Object.defineProperty(process, 'platform', { value: 'win32' });\n` +
        `const realOpen = fs.openSync;\n` +
        `fs.openSync = (p, ...rest) => { if (String(p).toUpperCase().includes('PHYSICALDRIVE')) throw Object.assign(new Error('no disk'), { code: 'ENOENT' }); return realOpen(p, ...rest); };\n` +
        `syncBuiltinESMExports();`;

      expect(runHandoff('codemie-claude', prelude).split('\n')[0]).toBe('false');
    });

    it('hands off in a Windows process without that disk that is refused the system config folder', () => {
      const prelude =
        `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n` +
        `Object.defineProperty(process, 'platform', { value: 'win32' });\n` +
        `const realOpen = fs.openSync;\n` +
        `fs.openSync = (p, ...rest) => { if (String(p).toUpperCase().includes('PHYSICALDRIVE')) throw Object.assign(new Error('no disk'), { code: 'ENOENT' }); return realOpen(p, ...rest); };\n` +
        `fs.readdirSync = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };\n` +
        `syncBuiltinESMExports();`;

      expect(runHandoff('codemie-claude', prelude).split('\n')[0]).toBe('true');
    });

    it('hands off in a Windows process that is not elevated', () => {
      const prelude =
        `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n` +
        `Object.defineProperty(process, 'platform', { value: 'win32' });\n` +
        `const realOpen = fs.openSync;\n` +
        `fs.openSync = (p, ...rest) => { if (String(p).toUpperCase().includes('PHYSICALDRIVE')) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return realOpen(p, ...rest); };\n` +
        `syncBuiltinESMExports();`;

      expect(runHandoff('codemie-claude', prelude).split('\n')[0]).toBe('true');
    });
  });
});

describe('bin stubs', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { bin: Record<string, string> };

  function code(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  }

  function staticSpecifiers(body: string): string[] {
    return [...body.matchAll(/^\s*import\s+(?:[^'"(]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map(m => m[1]);
  }

  it('bin/handoff.js imports only node: built-ins', () => {
    const body = code(readFileSync(HANDOFF_SRC, 'utf-8'));
    const specifiers = [...body.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)].map(m => m[1]);

    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier.startsWith('node:'), `non-builtin import: ${specifier}`).toBe(true);
    }
    expect(body).not.toMatch(/\brequire\s*\(/);
  });

  it.each(Object.entries(pkg.bin))('%s hands off first and loads nothing else statically', (name, file) => {
    const body = code(readFileSync(join(REPO_ROOT, file), 'utf-8'));
    const call = body.indexOf(`await handoff('${name}')`);
    const firstDynamicImport = body.indexOf('import(');

    expect(call, `no handoff('${name}') call`).toBeGreaterThan(-1);
    if (firstDynamicImport !== -1) expect(call).toBeLessThan(firstDynamicImport);
    for (const specifier of staticSpecifiers(body)) {
      expect(
        specifier.startsWith('node:') || specifier === './handoff.js' || specifier === './relaunch.js',
        `${file}: static import ${specifier}`,
      ).toBe(true);
    }
  });
});

describe.skipIf(ELEVATED)('end to end through the real stubs', () => {
  const hasDist = existsSync(join(REPO_ROOT, 'dist', 'cli', 'index.js'));
  const repoVersion = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
  const E2E_VERSION = '99.0.0';
  let root: string;
  let home: string;
  let folder: string;
  let pkgRoot: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'codemie-handoff-e2e-')));
    home = join(root, 'home');
    folder = join(home, 'versions', E2E_VERSION);
    pkgRoot = join(folder, 'node_modules', '@codemieai', 'code');
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(home, 'versions', 'active.json'),
      JSON.stringify({ schema: 1, version: E2E_VERSION, globalDir: realpathSync(REPO_ROOT), installedOver: repoVersion }),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(file: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', file), ...args], {
      env: { ...process.env, CODEMIE_HOME: home, CODEMIE_DEBUG: '' },
      encoding: 'utf-8',
      timeout: 25_000,
    });
    return { code: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  it('a global stub runs the version folder entry instead of its own code', () => {
    mkdirSync(join(pkgRoot, 'bin'));
    writeFileSync(
      join(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@codemieai/code', version: E2E_VERSION, bin: { codemie: './bin/codemie.js', 'codemie-mcp-proxy': './bin/codemie-mcp-proxy.js' } }),
    );
    writeFileSync(join(pkgRoot, 'bin', 'codemie.js'), 'console.log("wrong entry");\n');
    writeFileSync(
      join(pkgRoot, 'bin', 'codemie-mcp-proxy.js'),
      `const id = globalThis[Symbol.for('codemie.install-identity')]; console.log('FROM-VERSION ' + id.invokedAs + ' ' + id.version);\n`,
    );

    const res = run('codemie-mcp-proxy.js', []);

    expect(res.stdout.trim()).toBe(`FROM-VERSION codemie-mcp-proxy ${E2E_VERSION}`);
    expect(res.code).toBe(0);
  });

  describe.skipIf(!hasDist)('a name the active version does not ship (needs npm run build)', () => {
    beforeEach(() => {
      const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { bin: Record<string, string> };
      const bin = { ...repoPkg.bin };
      delete bin['codemie-gemini'];
      delete bin['codemie-mcp-proxy'];
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ ...repoPkg, version: E2E_VERSION, bin }));
      symlinkSync(join(REPO_ROOT, 'bin'), join(pkgRoot, 'bin'), 'dir');
      symlinkSync(join(REPO_ROOT, 'dist'), join(pkgRoot, 'dist'), 'dir');
    });

    it('prints the replacement of a retired agent and exits 1', () => {
      const res = run('codemie-gemini.js', ['--help']);

      expect(res.code).toBe(1);
      expect(res.stderr).toContain('codemie-agy');
    });

    it('says the command is not available in the active version and exits 1', () => {
      const res = run('codemie-mcp-proxy.js', ['https://example.invalid/mcp']);

      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`not available in CodeMie ${E2E_VERSION}`);
    });
  });
});
