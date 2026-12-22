import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp, { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const identityMock = vi.hoisted(() => vi.fn());
const elevatedMock = vi.hoisted(() => vi.fn(() => false));

vi.mock('../../install-identity.js', () => ({ installIdentity: () => identityMock() }));
vi.mock('../elevation.js', () => ({ isElevatedProcess: () => elevatedMock() }));

import { canWriteFolder, isNpmGlobalInstall, updateBlocker } from '../update-eligibility.js';

const PACKAGE_PARTS = ['node_modules', '@codemieai', 'code'];
const onWindows = process.platform === 'win32';

describe('update eligibility', () => {
  const platform = process.platform;
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'codemie-eligibility-')));
    elevatedMock.mockReturnValue(false);
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  /** Plants a CodeMie package at `root` and makes it the running install. */
  async function plantPackage(root: string): Promise<string> {
    await mkdir(path.join(root, 'bin'), { recursive: true });
    await writeFile(path.join(root, 'bin', 'codemie.js'), '');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: '@codemieai/code', bin: { codemie: './bin/codemie.js', 'codemie-code': './bin/codemie.js' } })
    );
    identityMock.mockReturnValue({ globalRoot: root });
    return root;
  }

  /** Lays out what `npm install -g --prefix <prefix>` leaves behind; `command` is the link npm made. */
  async function plantGlobal(prefix: string, command = 'codemie'): Promise<string> {
    const root = await plantPackage(path.join(prefix, ...(onWindows ? [] : ['lib']), ...PACKAGE_PARTS));
    if (onWindows) {
      await writeFile(path.join(prefix, 'codemie.cmd'), '');
    } else {
      await mkdir(path.join(prefix, 'bin'), { recursive: true });
      await symlink(path.join('..', 'lib', ...PACKAGE_PARTS, 'bin', 'codemie.js'), path.join(prefix, 'bin', command));
    }
    return root;
  }

  describe('isNpmGlobalInstall', () => {
    it('accepts an npm global install under any prefix', async () => {
      await plantGlobal(path.join(dir, 'custom', 'prefix'));
      expect(await isNpmGlobalInstall()).toBe(true);
    });

    it.skipIf(onWindows)('accepts an install whose codemie link another package took over', async () => {
      await plantGlobal(dir, 'codemie-code');
      await symlink(process.execPath, path.join(dir, 'bin', 'codemie'));
      expect(await isNpmGlobalInstall()).toBe(true);
    });

    it('refuses a git checkout', async () => {
      await plantPackage(path.join(dir, 'codemie-code'));
      expect(await isNpmGlobalInstall()).toBe(false);
    });

    it('refuses a checkout that npm link put into the global folder', async () => {
      const checkout = await plantPackage(path.join(dir, 'checkout'));
      const linked = path.join(dir, ...(onWindows ? [] : ['lib']), ...PACKAGE_PARTS);
      await mkdir(path.dirname(linked), { recursive: true });
      await symlink(checkout, linked, 'junction');
      identityMock.mockReturnValue({ globalRoot: linked });
      expect(await isNpmGlobalInstall()).toBe(false);
    });

    it.each([
      ['a project', ['project']],
      ['the npx cache', ['_npx', 'abc']],
      ['a project folder named lib', ['repo', 'lib']],
    ])('refuses a copy in node_modules of %s', async (_name, parts) => {
      await plantPackage(path.join(dir, ...parts, ...PACKAGE_PARTS));
      expect(await isNpmGlobalInstall()).toBe(false);
    });

    it('refuses a missing package', async () => {
      identityMock.mockReturnValue({ globalRoot: path.join(dir, 'lib', ...PACKAGE_PARTS) });
      expect(await isNpmGlobalInstall()).toBe(false);
    });
  });

  describe('canWriteFolder on Windows', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    it('is false when a file cannot be created, although fs.access says writable', async () => {
      vi.spyOn(fsp, 'access').mockResolvedValue(undefined);
      vi.spyOn(fsp, 'open').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }));
      expect(await canWriteFolder(dir)).toBe(false);
      expect(await readdir(dir)).toEqual([]);
    });

    it('is true when a file can be created, uses a new name each time and leaves nothing behind', async () => {
      const open = vi.spyOn(fsp, 'open');
      expect(await canWriteFolder(dir)).toBe(true);
      expect(await canWriteFolder(dir)).toBe(true);
      expect(open.mock.calls[0][0]).not.toBe(open.mock.calls[1][0]);
      expect(await readdir(dir)).toEqual([]);
    });

    it('removes the file even when closing it fails', async () => {
      const realOpen = fsp.open.bind(fsp);
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          throw new Error('close failed');
        };
        return handle;
      });
      await canWriteFolder(dir);
      expect(await readdir(dir)).toEqual([]);
    });
  });

  describe('updateBlocker', () => {
    it('is null for a writable global install', async () => {
      await plantGlobal(dir);
      expect(await updateBlocker()).toBeNull();
    });

    it('names elevation, not write access, for an elevated process', async () => {
      await plantGlobal(dir);
      elevatedMock.mockReturnValue(true);
      expect(await updateBlocker()).toBe('elevated');
    });

    it('names the install kind first: running a checkout without elevation would not help', async () => {
      await plantPackage(path.join(dir, 'checkout'));
      elevatedMock.mockReturnValue(true);
      expect(await updateBlocker()).toBe('not-global');
    });

    it.skipIf(onWindows)('names missing write access', async () => {
      await plantGlobal(dir);
      vi.spyOn(fsp, 'access').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      expect(await updateBlocker()).toBe('not-writable');
    });
  });
});
