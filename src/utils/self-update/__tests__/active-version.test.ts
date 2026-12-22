import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('active-version pointer', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-active-version-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  async function load(): Promise<typeof import('../active-version.js')> {
    return import('../active-version.js');
  }

  async function writeRaw(content: string): Promise<void> {
    const mod = await load();
    await mkdir(mod.versionsRoot(), { recursive: true });
    await writeFile(mod.pointerPath(), content, 'utf-8');
  }

  const pointer = {
    schema: 1 as const,
    version: '0.18.0',
    globalDir: '/usr/lib/node_modules/@codemieai/code',
    installedOver: '0.17.10',
    previous: '0.17.10',
  };

  describe('paths', () => {
    it('should place the versions root under the CodeMie home', async () => {
      const mod = await load();
      expect(mod.versionsRoot()).toBe(path.join(home, 'versions'));
      expect(mod.pointerPath().startsWith(mod.versionsRoot() + path.sep)).toBe(true);
    });

    it('should derive the version folder from the version alone', async () => {
      const mod = await load();
      expect(mod.versionDir('0.18.0')).toBe(path.join(home, 'versions', '0.18.0'));
    });

    it('should put the package root under node_modules of the version folder', async () => {
      const mod = await load();
      expect(mod.CODEMIE_PACKAGE_NAME).toBe('@codemieai/code');
      expect(mod.versionPackageRoot('0.18.0')).toBe(
        path.join(home, 'versions', '0.18.0', 'node_modules', '@codemieai', 'code')
      );
    });
  });

  describe('isValidVersionSegment', () => {
    it('should accept semver versions with prerelease and build parts', async () => {
      const { isValidVersionSegment } = await load();
      for (const v of ['0.18.0', '1.2.3-beta.1', '10.0.0-rc.2+build.5']) {
        expect(isValidVersionSegment(v)).toBe(true);
      }
    });

    it('should reject path-like and non-semver values', async () => {
      const { isValidVersionSegment } = await load();
      for (const v of ['', '..', '../x', '1.2', 'v1.2.3', '1.2.3/..', '1.2.3\\x', ' 1.2.3', 'latest']) {
        expect(isValidVersionSegment(v)).toBe(false);
      }
    });
  });

  describe('read and write', () => {
    it('should round-trip a written pointer', async () => {
      const mod = await load();
      await mod.writeActiveVersion(pointer);
      expect(await mod.readActiveVersion()).toEqual(pointer);
    });

    it('should read null when there is no pointer', async () => {
      const mod = await load();
      expect(await mod.readActiveVersion()).toBeNull();
    });

    it('should read null for an unknown schema', async () => {
      await writeRaw(JSON.stringify({ ...pointer, schema: 2 }));
      expect(await (await load()).readActiveVersion()).toBeNull();
    });

    it('should read null for malformed JSON', async () => {
      await writeRaw('{ not json');
      expect(await (await load()).readActiveVersion()).toBeNull();
    });

    it('should read null for a version that escapes the versions folder', async () => {
      await writeRaw(JSON.stringify({ ...pointer, version: '../x' }));
      expect(await (await load()).readActiveVersion()).toBeNull();
    });

    it('should read null when a required field is missing or mistyped', async () => {
      const mod = await load();
      await writeRaw(JSON.stringify({ schema: 1, version: '0.18.0', globalDir: 5, installedOver: '0.17.10' }));
      expect(await mod.readActiveVersion()).toBeNull();
      await writeRaw(JSON.stringify({ schema: 1, version: '0.18.0', globalDir: '/g' }));
      expect(await mod.readActiveVersion()).toBeNull();
    });

    it('should ignore any dir field in the file when resolving the folder', async () => {
      const mod = await load();
      await writeRaw(JSON.stringify({ ...pointer, dir: '/etc' }));
      const read = await mod.readActiveVersion();
      expect(read).not.toBeNull();
      expect(mod.versionDir(read!.version)).toBe(path.join(home, 'versions', '0.18.0'));
      expect(read).not.toHaveProperty('dir');
    });

    it('should drop a previous that is not a valid version', async () => {
      await writeRaw(JSON.stringify({ ...pointer, previous: '../y' }));
      const read = await (await load()).readActiveVersion();
      expect(read).not.toBeNull();
      expect(read).not.toHaveProperty('previous');
    });
  });

  describe('atomic write', () => {
    it('should leave only the pointer file and no partial temp file behind', async () => {
      const mod = await load();
      await mod.writeActiveVersion(pointer);
      await mod.writeActiveVersion({ ...pointer, version: '0.18.1', previous: '0.18.0' });
      expect(await readdir(mod.versionsRoot())).toEqual([path.basename(mod.pointerPath())]);
      expect(JSON.parse(await readFile(mod.pointerPath(), 'utf-8')).version).toBe('0.18.1');
    });

    it('should keep the old pointer readable while concurrent writes run', async () => {
      const mod = await load();
      await mod.writeActiveVersion(pointer);
      const writes = Array.from({ length: 20 }, (_, i) =>
        mod.writeActiveVersion({ ...pointer, version: `0.18.${i + 1}` })
      );
      const reads: unknown[] = [];
      for (let i = 0; i < 20; i++) reads.push(await mod.readActiveVersion());
      await Promise.all(writes);
      expect(reads.every((r) => r !== null)).toBe(true);
    });

    it('should refuse to write a pointer with an invalid version', async () => {
      const mod = await load();
      const { SelfUpdateError } = await import('../../errors.js');
      await expect(mod.writeActiveVersion({ ...pointer, version: '../x' })).rejects.toBeInstanceOf(SelfUpdateError);
      expect(await mod.readActiveVersion()).toBeNull();
    });
  });

  describe('clearActiveVersion', () => {
    it('should remove the pointer', async () => {
      const mod = await load();
      await mod.writeActiveVersion(pointer);
      await mod.clearActiveVersion();
      expect(await mod.readActiveVersion()).toBeNull();
    });

    it('should not fail when there is no pointer', async () => {
      const mod = await load();
      await expect(mod.clearActiveVersion()).resolves.toBeUndefined();
    });
  });
});
