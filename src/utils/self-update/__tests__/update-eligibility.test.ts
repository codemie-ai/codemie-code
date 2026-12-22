import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp, { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const identityMock = vi.hoisted(() => vi.fn());
const elevatedMock = vi.hoisted(() => vi.fn(() => false));

vi.mock('../../install-identity.js', () => ({ installIdentity: () => identityMock() }));
vi.mock('../elevation.js', () => ({ isElevatedProcess: () => elevatedMock() }));

import { isNpmGlobalInstall, updateBlocker } from '../update-eligibility.js';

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

  describe('updateBlocker', () => {
    it('is null for a global install', async () => {
      await plantGlobal(dir);
      expect(await updateBlocker()).toBeNull();
    });

    it('names elevation for an elevated process', async () => {
      await plantGlobal(dir);
      elevatedMock.mockReturnValue(true);
      expect(await updateBlocker()).toBe('elevated');
    });

    it('names the install kind first: running a checkout without elevation would not help', async () => {
      await plantPackage(path.join(dir, 'checkout'));
      elevatedMock.mockReturnValue(true);
      expect(await updateBlocker()).toBe('not-global');
    });

    it('is null for a global package this user cannot write: updates never touch it', async () => {
      await plantGlobal(dir);
      const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
      vi.spyOn(fsp, 'access').mockRejectedValue(denied);
      vi.spyOn(fsp, 'open').mockRejectedValue(denied);
      expect(await updateBlocker()).toBeNull();
    });
  });
});
