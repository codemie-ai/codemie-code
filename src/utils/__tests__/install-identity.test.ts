import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
});
