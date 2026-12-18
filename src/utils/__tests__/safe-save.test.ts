import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { link, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link) };
});

const { saveStream, isUnsafeName, isPortableName, TargetExistsError, DownloadSizeMismatchError } = await import(
  '../safe-save.js'
);
type CreatedFile = import('../safe-save.js').CreatedFile;

let dir: string;
let target: string;

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function bytes(text: string): Readable {
  return Readable.from([Buffer.from(text)]);
}

async function entries(): Promise<string[]> {
  return (await readdir(dir)).sort();
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not met');
}

beforeEach(async () => {
  vi.mocked(link).mockReset();
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'safe-save-')));
  target = path.join(dir, 'page.html');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('saveStream', () => {
  it('refuses a target that exists before the transfer', async () => {
    await writeFile(target, 'old');
    const read = vi.fn();
    const stream = new Readable({ read });

    await expect(saveStream({ stream }, target, { force: false })).rejects.toBeInstanceOf(TargetExistsError);

    expect(read).not.toHaveBeenCalled();
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await entries()).toEqual(['page.html']);
  });

  it('never replaces a file that appears during the transfer', async () => {
    const stream = new PassThrough();
    const saving = saveStream({ stream }, target, { force: false });
    stream.write('new');
    await until(async () => (await entries()).length === 1);

    await writeFile(target, 'original');
    stream.end();

    await expect(saving).rejects.toBeInstanceOf(TargetExistsError);
    expect(await readFile(target, 'utf8')).toBe('original');
    expect(await entries()).toEqual(['page.html']);
  });

  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK'])(
    'falls back to an exclusive reservation when link is unsupported (%s)',
    async (code) => {
      vi.mocked(link).mockRejectedValue(errnoError(code));

      await expect(saveStream({ stream: bytes('saved') }, target, { force: false })).resolves.toBe(5);
      expect(await readFile(target, 'utf8')).toBe('saved');
      expect(await entries()).toEqual(['page.html']);

      // The reservation, not a plain rename, is what keeps a file that appears meanwhile.
      const other = path.join(dir, 'other.html');
      const stream = new PassThrough();
      const saving = saveStream({ stream }, other, { force: false });
      stream.write('new');
      await until(async () => (await entries()).length === 2);
      await writeFile(other, 'original');
      stream.end();

      await expect(saving).rejects.toBeInstanceOf(TargetExistsError);
      expect(await readFile(other, 'utf8')).toBe('original');
      expect(await entries()).toEqual(['other.html', 'page.html']);
    },
  );

  it('refuses a stream shorter than contentLength', async () => {
    await expect(
      saveStream({ stream: bytes('abc'), contentLength: 10 }, target, { force: false }),
    ).rejects.toBeInstanceOf(DownloadSizeMismatchError);
    expect(await entries()).toEqual([]);
  });

  it('removes the temp file on abort', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const created = new Set<CreatedFile>();
    const saving = saveStream({ stream }, target, { force: false, signal: controller.signal, created });
    stream.write('part');
    await until(async () => (await entries()).length === 1);

    controller.abort();

    await expect(saving).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
    expect(await entries()).toEqual([]);
    expect(created.size).toBe(0);
  });

  it('force renames over an existing file', async () => {
    await writeFile(target, 'old');

    await expect(saveStream({ stream: bytes('new') }, target, { force: true })).resolves.toBe(3);

    expect(await readFile(target, 'utf8')).toBe('new');
    expect(await entries()).toEqual(['page.html']);
  });
});

describe('file name predicates', () => {
  it('calls a name unsafe when it is empty, a dot name, or holds a separator or a control character', () => {
    for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\u001fb']) {
      expect(isUnsafeName(name)).toBe(true);
    }
    for (const name of ['page.html', '.env', 'a:b', 'NUL', '...']) {
      expect(isUnsafeName(name)).toBe(false);
    }
  });

  it('calls a name portable unless it starts with a dot, holds a colon or is a device name', () => {
    for (const name of ['.npmrc', 'a:b.html', 'NUL', 'con.zip', 'com1.txt', 'LPT9']) {
      expect(isPortableName(name)).toBe(false);
    }
    for (const name of ['page.html', 'console.html', 'com10.txt', 'a.b']) {
      expect(isPortableName(name)).toBe(true);
    }
  });
});
