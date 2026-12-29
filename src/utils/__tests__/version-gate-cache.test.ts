/**
 * The version-gate cache round-trips through the CodeMie home and never throws on bad input.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  writeVersionGateCache,
  readVersionGateCache,
} from '../version-gate-cache.js';

let home: string;
const originalHome = process.env.CODEMIE_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codemie-version-gate-'));
  process.env.CODEMIE_HOME = home;
});

afterEach(async () => {
  if (originalHome === undefined) {
    delete process.env.CODEMIE_HOME;
  } else {
    process.env.CODEMIE_HOME = originalHome;
  }
  await rm(home, { recursive: true, force: true });
});

describe('writeVersionGateCache / readVersionGateCache', () => {
  it('round-trips a record through the CodeMie home', async () => {
    await writeVersionGateCache({ requiredVersion: '0.17.2', install: 'connect-managed' });

    const record = await readVersionGateCache();
    expect(record?.requiredVersion).toBe('0.17.2');
    expect(record?.install).toBe('connect-managed');
    expect(typeof record?.seenAt).toBe('string');
    expect(Number.isNaN(Date.parse(record!.seenAt))).toBe(false);
  });

  it('round-trips a record without a required version', async () => {
    await writeVersionGateCache({ install: 'standalone' });

    const record = await readVersionGateCache();
    expect(record?.requiredVersion).toBeUndefined();
    expect(record?.install).toBe('standalone');
  });

  it('writes into .version-gate.json under the home', async () => {
    await writeVersionGateCache({ requiredVersion: '0.17.2', install: 'standalone' });

    const onDisk = JSON.parse(await fs.readFile(join(home, '.version-gate.json'), 'utf-8'));
    expect(onDisk.requiredVersion).toBe('0.17.2');
  });

  it('returns null when the cache is missing', async () => {
    expect(await readVersionGateCache()).toBeNull();
  });

  it('returns null when the cache is malformed', async () => {
    await fs.writeFile(join(home, '.version-gate.json'), 'not json', 'utf-8');
    expect(await readVersionGateCache()).toBeNull();
  });

  it('returns null when the cache is not an object', async () => {
    await fs.writeFile(join(home, '.version-gate.json'), '"standalone"', 'utf-8');
    expect(await readVersionGateCache()).toBeNull();
  });

  it('returns null when the install type is unusable', async () => {
    await fs.writeFile(
      join(home, '.version-gate.json'),
      JSON.stringify({ requiredVersion: '0.17.2', install: 'brew' }),
      'utf-8'
    );
    expect(await readVersionGateCache()).toBeNull();
  });

  it('returns null when the required version is not a string', async () => {
    await fs.writeFile(
      join(home, '.version-gate.json'),
      JSON.stringify({ requiredVersion: 17, install: 'standalone' }),
      'utf-8'
    );
    expect(await readVersionGateCache()).toBeNull();
  });
});