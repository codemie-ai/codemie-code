import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { ownerHash, RECEIVER_OWNER_HASH } from '@/agents/core/evidence/api-identity.js';
import {
  readBackgroundChoice,
  readStoredDestination,
  sameDestination,
  writeIngestDestination,
  writeLocalFolderDestination,
  writeStoredDestination,
} from '../stored-destination.js';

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

describe('background choice', () => {
  const localRecord = JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 });

  it('reads each form of the record', async () => {
    expect(await readBackgroundChoice()).toEqual({ kind: 'none' });

    writeFileSync(file, JSON.stringify({ version: 1, ...value, savedAt: 5 }));
    expect(await readBackgroundChoice()).toEqual({ kind: 'project', value: { ...value, savedAt: 5 } });

    writeFileSync(file, localRecord);
    expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    expect(await readStoredDestination()).toEqual({ kind: 'none' });
  });

  it.each([
    ['unknown kind', JSON.stringify({ version: 2, kind: 'cloud', savedAt: 1 })],
    ['no savedAt', JSON.stringify({ version: 2, kind: 'local-folder' })],
    ['version 3', JSON.stringify({ version: 3, kind: 'local-folder', savedAt: 1 })],
    ['corrupt', '{not json'],
  ])('reads a %s record as unreadable, and neither writer changes it', async (_n, bytes) => {
    writeFileSync(file, bytes);
    expect(await readBackgroundChoice()).toEqual({ kind: 'unreadable' });
    expect(await readStoredDestination()).toEqual({ kind: 'unreadable' });
    await expect(writeLocalFolderDestination()).rejects.toBeInstanceOf(ConfigurationError);
    await expect(writeStoredDestination(value)).rejects.toBeInstanceOf(ConfigurationError);
    expect(readFileSync(file, 'utf-8')).toBe(bytes);
  });

  it('writes the local-folder record over a project one with exactly version, kind and savedAt, mode 0600', async () => {
    await writeStoredDestination(value);
    await writeLocalFolderDestination();
    const written = JSON.parse(readFileSync(file, 'utf-8'));
    expect(Object.keys(written).sort()).toEqual(['kind', 'savedAt', 'version']);
    expect(written).toMatchObject({ version: 2, kind: 'local-folder' });
    expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes a project record over a local-folder one', async () => {
    writeFileSync(file, localRecord);
    await writeStoredDestination(value);
    const read = await readBackgroundChoice();
    expect(read.kind === 'project' && read.value.project).toBe('Proj-A');
  });

  // 0.17.6 reads the record with the version-1 rule alone: any version other than 1 is unreadable.
  it('the record this build writes is unreadable by the version-1 reader rule', async () => {
    await writeLocalFolderDestination();
    const written = JSON.parse(readFileSync(file, 'utf-8')) as { version: unknown };
    const versionOneReader = (r: { version: unknown }) => (r.version === 1 ? 'stored' : 'unreadable');
    expect(versionOneReader(written)).toBe('unreadable');
  });

  // 0.17.5 and earlier read no stored record: their cold start looks at the connection record, their local mode at the
  // `local` key of the sync settings. A home with the local-folder record holds neither, so those releases find no
  // proxy to start and no local mode of their own.
  it('the local-folder record leaves what releases before the stored record look at as they were', async () => {
    const releasesBeforeLookAt = { connectionRecord: 'proxy-connection.json', syncSettings: 'analytics-sync.json', localKey: 'local' };
    writeFileSync(join(process.env.CODEMIE_HOME!, releasesBeforeLookAt.syncSettings), JSON.stringify({ webhookUrl: 'https://x.invalid/h', includeExternal: 'always' }));

    await writeLocalFolderDestination();

    expect(existsSync(join(process.env.CODEMIE_HOME!, releasesBeforeLookAt.connectionRecord))).toBe(false);
    const settings = JSON.parse(readFileSync(join(process.env.CODEMIE_HOME!, releasesBeforeLookAt.syncSettings), 'utf-8')) as Record<string, unknown>;
    expect(settings).not.toHaveProperty(releasesBeforeLookAt.localKey);
  });
});

describe('ingest destination', () => {
  const ingest = { ingestUrl: 'https://ingest.example.com/v1/otlp', project: 'P', consent: 'yes' as const, receiverAssignsOwner: true };

  it('round-trips as an ingest choice, stored reads none', async () => {
    await writeIngestDestination(ingest);
    const choice = await readBackgroundChoice();
    expect(choice.kind).toBe('ingest');
    if (choice.kind !== 'ingest') return;
    expect(choice.value).toMatchObject(ingest);
    expect(typeof choice.value.savedAt).toBe('number');
    expect(JSON.parse(readFileSync(file, 'utf-8')).version).toBe(3);
    expect(await readStoredDestination()).toEqual({ kind: 'none' });
  });

  it('accepts a record without project and consent', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com', receiverAssignsOwner: false });
    const choice = await readBackgroundChoice();
    expect(choice.kind).toBe('ingest');
  });

  it.each([
    ['userinfo url', { ingestUrl: 'https://u:p@ingest.example.com' }],
    ['query url', { ingestUrl: 'https://ingest.example.com/x?token=1' }],
    ['blank url', { ingestUrl: '  ' }],
    ['bad consent', { consent: 'maybe' }],
  ])('reads unreadable for a v3 record with %s and refuses to overwrite it', async (_n, patch) => {
    writeFileSync(file, JSON.stringify({ version: 3, kind: 'ingest', ingestUrl: 'https://ingest.example.com', receiverAssignsOwner: true, savedAt: 1, ...patch }));
    expect(await readBackgroundChoice()).toEqual({ kind: 'unreadable' });
    await expect(writeIngestDestination(ingest)).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('round-trips the ingest headers next to the URL, and a record without them has none', async () => {
    await writeIngestDestination({ ...ingest, ingestHeaders: { Authorization: 'Bearer placeholder' } });
    const choice = await readBackgroundChoice();
    expect(choice.kind === 'ingest' && choice.value.ingestHeaders).toEqual({ Authorization: 'Bearer placeholder' });
    expect(JSON.parse(readFileSync(file, 'utf-8')).ingestHeaders).toEqual({ Authorization: 'Bearer placeholder' });

    await writeIngestDestination(ingest);
    const plain = await readBackgroundChoice();
    expect(plain.kind === 'ingest' && 'ingestHeaders' in plain.value).toBe(false);
    expect('ingestHeaders' in JSON.parse(readFileSync(file, 'utf-8'))).toBe(false);
  });

  it.each([
    ['a forbidden header', { Cookie: 'x' }],
    ['a bad name', { 'A B': 'x' }],
    ['a non-string value', { A: 1 }],
    ['an array', ['A: 1']],
  ])('reads unreadable for a v3 record with %s in its headers and refuses to overwrite it', async (_n, ingestHeaders) => {
    writeFileSync(file, JSON.stringify({ version: 3, kind: 'ingest', ingestUrl: 'https://ingest.example.com', receiverAssignsOwner: true, savedAt: 1, ingestHeaders }));
    expect(await readBackgroundChoice()).toEqual({ kind: 'unreadable' });
    await expect(writeIngestDestination(ingest)).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('refuses to save invalid headers', async () => {
    await expect(writeIngestDestination({ ...ingest, ingestHeaders: { Cookie: 'x' } })).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('preserves savedAt when re-saving unchanged ingestUrl, project, and consent (e.g. changing flushIntervalSeconds), and updates it when any of them changes', async () => {
    const initialSavedAt = 1_700_000_000_000;
    writeFileSync(
      file,
      JSON.stringify({ version: 3, kind: 'ingest', ...ingest, savedAt: initialSavedAt })
    );

    // Changing flushIntervalSeconds or headers with canonical equivalent URL/project preserves savedAt.
    await writeIngestDestination({
      ingestUrl: 'https://INGEST.example.com/v1/otlp/',
      project: ' p ',
      consent: 'yes',
      receiverAssignsOwner: true,
      flushIntervalSeconds: 15,
      ingestHeaders: { Authorization: 'Bearer placeholder' },
    });
    const preserved = await readBackgroundChoice();
    expect(preserved.kind === 'ingest' && preserved.value.savedAt).toBe(initialSavedAt);
    expect(preserved.kind === 'ingest' && preserved.value.flushIntervalSeconds).toBe(15);

    // Changing consent refreshes savedAt.
    await writeIngestDestination({ ...ingest, consent: 'no' });
    const changedConsent = await readBackgroundChoice();
    expect(changedConsent.kind).toBe('ingest');
    if (changedConsent.kind !== 'ingest') return;
    expect(changedConsent.value.savedAt).toBeGreaterThan(initialSavedAt);

    // Changing project refreshes savedAt.
    const afterConsent = changedConsent.value.savedAt;
    await writeIngestDestination({ ...ingest, consent: 'no', project: 'Q' });
    const changedProject = await readBackgroundChoice();
    expect(changedProject.kind === 'ingest' && changedProject.value.savedAt).toBeGreaterThan(afterConsent);

    // Changing ingestUrl refreshes savedAt.
    const afterProject = changedProject.kind === 'ingest' ? changedProject.value.savedAt : afterConsent;
    await writeIngestDestination({ ...ingest, consent: 'no', project: 'Q', ingestUrl: 'https://other.example.com/v1/otlp' });
    const changedUrl = await readBackgroundChoice();
    expect(changedUrl.kind === 'ingest' && changedUrl.value.savedAt).toBeGreaterThan(afterProject);
  });

  it('normalizes trailing whitespace and slashes when saving ingestUrl', async () => {
    await writeIngestDestination({ ...ingest, ingestUrl: 'https://INGEST.example.com/v1/otlp/ ' });
    const choice = await readBackgroundChoice();
    expect(choice.kind).toBe('ingest');
    if (choice.kind !== 'ingest') return;
    expect(choice.value.ingestUrl).toBe('https://ingest.example.com/v1/otlp');
  });

  it('exposes a receiver owner hash no email can produce', () => {
    expect(RECEIVER_OWNER_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerHash('user@example.com')).not.toBe(RECEIVER_OWNER_HASH);
  });
});
