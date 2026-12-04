import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { ownerHash } from '@/agents/core/evidence/api-identity.js';
import { readStoredDestination, sameDestination, writeStoredDestination } from '../stored-destination.js';

let home: string;
let prev: string | undefined;
let file: string;

const value = {
  project: 'Proj-A',
  environmentUrl: 'https://codemie.example.com/code-assistant-api',
  owner: 'user@example.com',
  loginUrl: 'https://codemie.example.com',
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stored-dest-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = join(home, '.codemie');
  mkdirSync(process.env.CODEMIE_HOME, { recursive: true });
  file = join(process.env.CODEMIE_HOME, 'background-destination.json');
});

afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

describe('stored destination', () => {
  it('reads none when the file is missing', async () => {
    expect(await readStoredDestination()).toEqual({ kind: 'none' });
  });

  it('round-trips a write and writes exactly version plus the record keys, mode 0600', async () => {
    const before = Date.now();
    await writeStoredDestination(value);
    const read = await readStoredDestination();
    expect(read.kind).toBe('stored');
    if (read.kind !== 'stored') return;
    expect(read.value).toMatchObject(value);
    expect(read.value.savedAt).toBeGreaterThanOrEqual(before);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf-8'))).sort()).toEqual(
      ['environmentUrl', 'loginUrl', 'owner', 'project', 'savedAt', 'version']
    );
    expect(JSON.parse(readFileSync(file, 'utf-8')).version).toBe(1);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('creates a missing CodeMie home with mode 0700', async () => {
    process.env.CODEMIE_HOME = join(home, 'fresh', '.codemie');
    await writeStoredDestination(value);
    expect(statSync(process.env.CODEMIE_HOME).mode & 0o777).toBe(0o700);
  });

  it('replaces a readable record', async () => {
    await writeStoredDestination(value);
    await writeStoredDestination({ ...value, project: 'Proj-B' });
    const read = await readStoredDestination();
    expect(read.kind === 'stored' && read.value.project).toBe('Proj-B');
  });

  it.each([
    ['corrupt', '{not json'],
    ['version 2', JSON.stringify({ version: 2, ...value, savedAt: 1 })],
    ['missing key', JSON.stringify({ version: 1, project: 'p', environmentUrl: 'https://x', owner: 'o', savedAt: 1 })],
    ['wrong type', JSON.stringify({ version: 1, ...value, savedAt: 'now' })],
  ])('reads unreadable for a %s file and refuses to overwrite it', async (_n, bytes) => {
    writeFileSync(file, bytes);
    expect(await readStoredDestination()).toEqual({ kind: 'unreadable' });
    const err = await writeStoredDestination(value).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as Error).message).toContain(file);
    expect(readFileSync(file, 'utf-8')).toBe(bytes);
  });

  it('compares destinations canonically', () => {
    const stored = { ...value, savedAt: 1 };
    expect(sameDestination(stored, { ...value, project: ' proj-a ', environmentUrl: 'HTTPS://Codemie.Example.com/code-assistant-api/', owner: ' USER@example.com ' })).toBe(true);
    expect(sameDestination(stored, { ...value, project: 'other' })).toBe(false);
    expect(sameDestination(stored, { ...value, environmentUrl: 'https://other.example.com/code-assistant-api' })).toBe(false);
    expect(sameDestination(stored, { ...value, owner: 'someone@example.com' })).toBe(false);
    expect(ownerHash(value.owner)).toHaveLength(64);
  });

  it.each(['project', 'environmentUrl', 'owner', 'loginUrl'] as const)(
    'S2 CR-047: stored destination with an empty %s is rejected',
    async (field) => {
      const bytes = JSON.stringify({ version: 1, ...value, [field]: '  ', savedAt: 1 });
      writeFileSync(file, bytes);
      expect(await readStoredDestination()).toEqual({ kind: 'unreadable' });

      rmSync(file);
      const err = await writeStoredDestination({ ...value, [field]: '' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigurationError);
      expect(await readStoredDestination()).toEqual({ kind: 'none' });
    }
  );
});
