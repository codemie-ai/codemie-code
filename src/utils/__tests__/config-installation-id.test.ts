import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A path whose `readFile` fails with `EACCES`; every other call reaches the real file system. */
let unreadable: string | undefined;
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (unreadable !== undefined && String(args[0]) === unreadable) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${unreadable}'`), { code: 'EACCES' });
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});

let home: string;

/** `getInstallationId` of a fresh module: its path is fixed at import, after `CODEMIE_HOME` points at the temp home. */
async function loadGetInstallationId() {
  vi.resetModules();
  return (await import('../config.js')).getInstallationId;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'installation-id-'));
  vi.stubEnv('CODEMIE_HOME', home);
});

afterEach(async () => {
  unreadable = undefined;
  vi.unstubAllEnvs();
  await (await import('@/utils/logger.js')).logger.close();
  rmSync(home, { recursive: true, force: true });
});

describe('getInstallationId', () => {
  it('no file → an id is made, written and answered again by a second call', async () => {
    const getInstallationId = await loadGetInstallationId();

    const first = await getInstallationId();

    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(join(home, 'installation-id'), 'utf-8')).toBe(first);
    expect(await getInstallationId()).toBe(first);
  });

  it('an id file whose read fails with EACCES → rejects with that error, and the file still holds its id', async () => {
    const idPath = join(home, 'installation-id');
    writeFileSync(idPath, 'existing-id');
    unreadable = idPath;
    const getInstallationId = await loadGetInstallationId();

    await expect(getInstallationId()).rejects.toMatchObject({ code: 'EACCES' });

    expect(readFileSync(idPath, 'utf-8')).toBe('existing-id');
  });
});
