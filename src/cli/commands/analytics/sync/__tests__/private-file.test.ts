import { mkdtemp, readFile, readdir, rename, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Set by a test: called once each `writeFile` of the module under test has put half its bytes on disk. */
let midWrite: ((target: string) => Promise<void>) | undefined;
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    rename: vi.fn(real.rename),
    writeFile: (async (target: string, data: string, options?: Parameters<typeof real.writeFile>[2]) => {
      if (midWrite === undefined || typeof data !== 'string') return real.writeFile(target, data, options);
      // A write the disk has taken half of: what a reader sees at that moment.
      await real.writeFile(target, data.slice(0, Math.floor(data.length / 2)), options);
      await midWrite(target);
      return real.writeFile(target, data, options);
    }) as typeof real.writeFile,
  };
});

import { writePrivateJson, writePrivateText } from '../private-file.js';

describe('writePrivateJson', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'private-file-test-'));
    path = join(dir, 'nested', 'secret.json');
  });

  afterEach(async () => {
    const { rm } = await import('fs/promises');
    await rm(dir, { recursive: true, force: true });
  });

  it('writes the given data as pretty-printed JSON, creating the parent directory', async () => {
    await writePrivateJson(path, { hello: 'world' });

    await expect(readFile(path, 'utf-8')).resolves.toBe(JSON.stringify({ hello: 'world' }, null, 2));
  });

  it('writes the file with mode 0600', async () => {
    await writePrivateJson(path, { a: 1 });

    if (process.platform !== 'win32') {
      const mode = (await stat(path)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('fixes permissions on a pre-existing wider-mode file after a write', async () => {
    const flatPath = join(dir, 'flat.json');
    await writeFile(flatPath, '{}', 'utf-8');
    const { chmod } = await import('fs/promises');
    await chmod(flatPath, 0o644);

    await writePrivateJson(flatPath, { b: 2 });

    if (process.platform !== 'win32') {
      const mode = (await stat(flatPath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('a read during a rewrite sees the old file or the new one, never half of it', async () => {
    await writePrivateJson(path, { at: 'old' });
    const seen: string[] = [];
    midWrite = async () => {
      seen.push(await readFile(path, 'utf-8'));
    };
    try {
      await writePrivateJson(path, { at: 'new', padding: 'x'.repeat(64) });
    } finally {
      midWrite = undefined;
    }

    const whole = [JSON.stringify({ at: 'old' }, null, 2), JSON.stringify({ at: 'new', padding: 'x'.repeat(64) }, null, 2)];
    expect(seen.length).toBeGreaterThan(0);
    for (const text of seen) expect(whole).toContain(text);
    await expect(readFile(path, 'utf-8')).resolves.toBe(whole[1]);
  });
});

describe('writePrivateText rename', () => {
  const originalPlatform = process.platform;
  const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });
  const ePerm = (): NodeJS.ErrnoException => Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const tempFiles = async (directory: string) => (await readdir(directory)).filter((name) => name.endsWith('.tmp'));
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'private-file-rename-'));
    path = join(dir, 'secret.txt');
    await writeFile(path, 'old');
    vi.mocked(rename).mockClear();
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.useRealTimers();
    const { rm } = await import('fs/promises');
    await rm(dir, { recursive: true, force: true });
  });

  it('win32: a rename that fails EPERM once is retried and the file holds the new text, mode 0600, no temp file left', async () => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let renameCalled!: () => void;
    const firstRename = new Promise<void>((resolve) => (renameCalled = resolve));
    vi.mocked(rename).mockImplementationOnce(async () => {
      renameCalled();
      throw ePerm();
    });

    const write = writePrivateText(path, 'new').then(() => 'written', (err: NodeJS.ErrnoException) => err.code);
    // The rename comes after real file I/O: once it has failed, the retry's wait is run on the fake clock.
    await firstRename;
    await vi.runAllTimersAsync();
    expect(await write).toBe('written');

    await expect(readFile(path, 'utf-8')).resolves.toBe('new');
    if (originalPlatform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await tempFiles(dir)).toEqual([]);
  });

  it('linux: the same EPERM is thrown at once and the temp file removed', async () => {
    setPlatform('linux');
    vi.mocked(rename).mockRejectedValueOnce(ePerm());

    await expect(writePrivateText(path, 'new')).rejects.toMatchObject({ code: 'EPERM' });

    await expect(readFile(path, 'utf-8')).resolves.toBe('old');
    expect(await tempFiles(dir)).toEqual([]);
  });
});
