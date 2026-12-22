import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const identityMock = vi.hoisted(() => vi.fn());
vi.mock('../../install-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../install-identity.js')>()),
  installIdentity: () => identityMock(),
}));

import { hasLiveLease, leaseVersionFolderFor } from '../version-lease.js';

describe('version folder leases', () => {
  let home: string;
  let folder: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-lease-'));
    vi.stubEnv('CODEMIE_HOME', home);
    folder = path.join(home, 'versions', '2.0.0');
    await mkdir(path.join(folder, 'node_modules', '@codemieai', 'code'), { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('keeps the running version folder for a detached child', async () => {
    identityMock.mockReturnValue({ codeRoot: path.join(folder, 'node_modules', '@codemieai', 'code') });

    await leaseVersionFolderFor(process.pid);

    expect(await hasLiveLease(folder)).toBe(true);
  });

  it('writes nothing for code outside a version folder', async () => {
    const codeRoot = path.join(home, '2.0.0', 'node_modules', '@codemieai', 'code');
    await mkdir(codeRoot, { recursive: true });
    identityMock.mockReturnValue({ codeRoot });

    await leaseVersionFolderFor(process.pid);

    expect(existsSync(path.join(home, '2.0.0', '.leases'))).toBe(false);
  });

  it('drops the lease of a dead process', async () => {
    await mkdir(path.join(folder, '.leases'));
    await writeFile(path.join(folder, '.leases', '424242'), '');
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });

    expect(await hasLiveLease(folder)).toBe(false);
    expect(await readdir(path.join(folder, '.leases'))).toEqual([]);
  });
});
