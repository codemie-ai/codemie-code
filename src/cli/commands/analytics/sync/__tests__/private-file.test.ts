import { mkdtemp, readFile, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Set by a test: called once each `writeFile` of the module under test has put half its bytes on disk. */
let midWrite: ((target: string) => Promise<void>) | undefined;
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    writeFile: (async (target: string, data: string, options?: Parameters<typeof real.writeFile>[2]) => {
      if (midWrite === undefined || typeof data !== 'string') return real.writeFile(target, data, options);
      // A write the disk has taken half of: what a reader sees at that moment.
      await real.writeFile(target, data.slice(0, Math.floor(data.length / 2)), options);
      await midWrite(target);
      return real.writeFile(target, data, options);
    }) as typeof real.writeFile,
  };
});

import { writePrivateJson } from '../private-file.js';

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
