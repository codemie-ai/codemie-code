import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { InstallIdentity } from '../install-identity.js';

const KEY = Symbol.for('codemie.install-identity');
const globals = globalThis as unknown as Record<symbol, unknown>;

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const packageVersion = (
  JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf-8')) as { version: string }
).version;

async function load(): Promise<typeof import('../install-identity.js')> {
  vi.resetModules();
  return import('../install-identity.js');
}

describe('install-identity', () => {
  beforeEach(() => {
    delete globals[KEY];
  });

  afterEach(() => {
    delete globals[KEY];
  });

  it('should expose the shared symbol key', async () => {
    const mod = await load();
    expect(mod.INSTALL_IDENTITY_KEY).toBe(KEY);
  });

  it('should mark the version code as started when it loads, under the key bin/handoff.js reads', async () => {
    const started = Symbol.for('codemie.version-code-started');
    delete globals[started];

    const mod = await load();

    expect(mod.VERSION_CODE_STARTED_KEY).toBe(started);
    expect(globals[started]).toBe(true);
    const handoff = readFileSync(path.join(packageRoot, 'bin', 'handoff.js'), 'utf-8');
    expect(handoff).toContain(`STARTED_KEY = Symbol.for('${started.description}')`);
  });

  describe('when the hand-off has set the global symbol', () => {
    const handed = {
      stableEntry: '/global/lib/node_modules/@codemieai/code/bin/codemie.js',
      globalRoot: '/global/lib/node_modules/@codemieai/code',
      codeRoot: '/home/u/.codemie/versions/1.2.3',
      version: '1.2.3',
      invokedAs: 'codemie-claude',
    };

    it('should return the handed-off identity from every getter', async () => {
      globals[KEY] = handed;
      const mod = await load();

      expect(mod.installIdentity()).toEqual(handed);
      expect(mod.stableEntry()).toBe(handed.stableEntry);
      expect(mod.codeRoot()).toBe(handed.codeRoot);
      expect(mod.activeVersion()).toBe('1.2.3');
    });

    it('should read the symbol once and keep the first identity', async () => {
      globals[KEY] = handed;
      const mod = await load();
      expect(mod.activeVersion()).toBe('1.2.3');

      globals[KEY] = { ...handed, version: '9.9.9' };
      expect(mod.activeVersion()).toBe('1.2.3');
    });
  });

  describe('when the global symbol is unset', () => {
    it('should fall back to the package root of the module file', async () => {
      const mod = await load();

      expect(mod.codeRoot()).toBe(packageRoot);
      expect(mod.installIdentity().globalRoot).toBe(packageRoot);
    });

    it('should derive stableEntry from codeRoot', async () => {
      const mod = await load();
      expect(mod.stableEntry()).toBe(path.join(mod.codeRoot(), 'bin', 'codemie.js'));
    });

    it('should take the version from the package.json at the package root', async () => {
      const mod = await load();
      expect(mod.activeVersion()).toBe(packageVersion);
    });

    it('should default invokedAs to codemie', async () => {
      const mod = await load();
      expect(mod.installIdentity().invokedAs).toBe('codemie');
    });
  });

  describe('when the package.json or paths helpers are unavailable', () => {
    afterEach(() => {
      vi.doUnmock('node:fs');
      vi.doUnmock('../paths.js');
    });

    it('should resolve codeRoot without the paths.js helpers', async () => {
      vi.doMock('../paths.js', () => ({}));
      const mod = await load();

      expect(mod.codeRoot()).toBe(packageRoot);
    });

    it('should degrade to an empty version instead of throwing when package.json is unreadable', async () => {
      vi.doMock('node:fs', async (importOriginal) => ({
        ...(await importOriginal<typeof import('node:fs')>()),
        readFileSync: vi.fn(() => undefined),
      }));
      const mod = await load();

      expect(() => mod.codeRoot()).not.toThrow();
      expect(mod.codeRoot()).toBe(packageRoot);
      expect(mod.activeVersion()).toBe('');
    });
  });

  // Runs the real module from a real version folder in its own process: `import.meta.url` decides the
  // root, and nothing else is there to import, so this also proves it needs Node built-ins only.
  describe('when code is started directly from a version folder', () => {
    let root: string;
    let home: string;
    let globalRoot: string;
    let versionRoot: string;

    const packageIn = (version: string): string =>
      path.join(home, 'versions', version, 'node_modules', '@codemieai', 'code');
    const writePackage = (dir: string, version: string, name = '@codemieai/code'): void => {
      mkdirSync(path.join(dir, 'dist', 'utils'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
      const source = readFileSync(path.join(packageRoot, 'src', 'utils', 'install-identity.ts'), 'utf-8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      writeFileSync(path.join(dir, 'dist', 'utils', 'install-identity.js'), outputText);
    };
    const pointerTo = (globalDir: string, over: Record<string, unknown> = {}): string =>
      JSON.stringify({ schema: 1, version: '2.0.0', globalDir, installedOver: '1.0.0', ...over });
    const writePointer = (content: string): void => writeFileSync(path.join(home, 'versions', 'active.json'), content);
    const identityFrom = (dir: string): InstallIdentity => {
      const url = pathToFileURL(path.join(dir, 'dist', 'utils', 'install-identity.js')).href;
      const script = `const m = await import(${JSON.stringify(url)}); console.log(JSON.stringify(m.installIdentity()));`;
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf-8',
        env: { ...process.env, CODEMIE_HOME: home },
      });
      return JSON.parse(stdout) as InstallIdentity;
    };

    beforeEach(() => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), 'identity-')));
      home = path.join(root, 'home');
      globalRoot = path.join(root, 'global', 'node_modules', '@codemieai', 'code');
      versionRoot = packageIn('2.0.0');
      writePackage(globalRoot, '1.0.0');
      writePackage(versionRoot, '2.0.0');
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('should take the global package from the pointer and keep the running folder as codeRoot', () => {
      writePointer(pointerTo(globalRoot));
      expect(identityFrom(versionRoot)).toEqual({
        stableEntry: path.join(globalRoot, 'bin', 'codemie.js'),
        globalRoot,
        codeRoot: versionRoot,
        version: '2.0.0',
        invokedAs: 'codemie',
      });
    });

    it('should do the same from a folder that is not the active one', () => {
      const older = packageIn('1.5.0');
      writePackage(older, '1.5.0');
      writePointer(pointerTo(globalRoot));
      expect(identityFrom(older)).toMatchObject({ globalRoot, codeRoot: older, version: '1.5.0' });
    });

    it('should ignore the pointer when the code runs outside the versions folder', () => {
      const checkout = path.join(root, 'checkout');
      writePackage(checkout, '3.0.0');
      writePointer(pointerTo(globalRoot));
      expect(identityFrom(checkout)).toMatchObject({ globalRoot: checkout, codeRoot: checkout });
    });

    it('should keep its own folder, without throwing, when no pointer names a usable global package', () => {
      const foreign = path.join(root, 'foreign');
      const other = packageIn('1.5.0');
      writePackage(foreign, '1.0.0', 'something-else');
      writePackage(other, '1.5.0');
      const own = { globalRoot: versionRoot, codeRoot: versionRoot };

      expect(identityFrom(versionRoot)).toMatchObject(own);
      for (const pointer of [
        '{ not json',
        'null',
        pointerTo(globalRoot, { schema: 2 }),
        pointerTo(globalRoot, { globalDir: 42 }),
        pointerTo('relative/dir'),
        pointerTo(path.join(root, 'gone')),
        pointerTo(foreign),
        pointerTo(other),
      ]) {
        writePointer(pointer);
        expect(identityFrom(versionRoot), pointer).toMatchObject(own);
      }
    });
  });
});
