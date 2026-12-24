/**
 * The destination record of a session (`session-destination.ts`): real files in a temp spool root; `writeFile` is
 * wrapped to interrupt one write part-way, and `link` to stand for a filesystem without hard links.
 * @group unit
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const io = vi.hoisted(() => ({ failNext: false, noHardLinks: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (io.failNext) {
        io.failNext = false;
        await actual.writeFile(args[0], '{"project":"Proj');
        throw Object.assign(new Error('disk full during write'), { code: 'ENOSPC' });
      }
      return actual.writeFile(...args);
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      if (io.noHardLinks) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return actual.link(...args);
    },
  };
});
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const DEST = { project: 'Proj A', environmentUrl: 'https://env.example.com', owner: 'a@example.com' };
let root = '';

const tempFiles = async (): Promise<string[]> => (await readdir(root)).filter((name) => name.endsWith('.tmp'));

beforeEach(async () => {
  vi.resetModules();
  io.failNext = false;
  io.noHardLinks = false;
  root = await mkdtemp(join(tmpdir(), 'session-destination-'));
  const { useSpoolRoot } = await import('../spool-paths.js');
  useSpoolRoot(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('S1 CR-047: destination record survives an interrupted write', async () => {
  const { claimSessionDestination, readSessionDestination } = await import('../session-destination.js');

  io.failNext = true;
  expect(await claimSessionDestination('s-1', DEST)).toEqual(DEST);
  // The interrupted write left no partial record behind: the next post records the destination, and it reads back.
  expect(await claimSessionDestination('s-1', DEST)).toEqual(DEST);
  expect(await readSessionDestination('s-1')).toEqual(DEST);
});

it('a recorded destination is kept: a later claim with another destination gets the first one', async () => {
  const { claimSessionDestination } = await import('../session-destination.js');
  const other = { ...DEST, project: 'Proj B' };

  expect(await claimSessionDestination('s-2', DEST)).toEqual(DEST);
  expect(await claimSessionDestination('s-2', other)).toEqual(DEST);
});

it('CR-009: a spool root without hard links still records the destination once', async () => {
  const { claimSessionDestination, readSessionDestination } = await import('../session-destination.js');
  const other = { ...DEST, project: 'Proj B' };
  io.noHardLinks = true;

  expect(await claimSessionDestination('s-3', DEST)).toEqual(DEST);
  expect(await readSessionDestination('s-3')).toEqual(DEST);
  // Recorded once: a later post under another proxy keeps the first destination.
  expect(await claimSessionDestination('s-3', other)).toEqual(DEST);
  expect(await tempFiles()).toEqual([]);
});

it('CR-009: without hard links an unreadable record is left as it is', async () => {
  const { claimSessionDestination } = await import('../session-destination.js');
  const { destinationRecordFile } = await import('../spool-paths.js');
  io.noHardLinks = true;
  await writeFile(destinationRecordFile('s-4'), '{"project":"Proj');

  expect(await claimSessionDestination('s-4', DEST)).toEqual(DEST);
  expect(await readFile(destinationRecordFile('s-4'), 'utf-8')).toBe('{"project":"Proj');
  expect(await tempFiles()).toEqual([]);
});

it('records the collection of an ingest destination and reads it back', async () => {
  const { claimSessionDestination, readSessionDestination, sessionCollection } = await import('../session-destination.js');
  const ingest = { project: '', environmentUrl: 'https://ingest.example.com', owner: 'receiver', collection: 'ingest' as const };

  expect(await claimSessionDestination('s-5', ingest)).toEqual(ingest);
  expect(await readSessionDestination('s-5')).toEqual(ingest);
  expect(await sessionCollection('s-5')).toBe('ingest');
});

it('a destination with no recorded collection, or no record at all, is a login session', async () => {
  const { claimSessionDestination, sessionCollection } = await import('../session-destination.js');

  await claimSessionDestination('s-6', DEST);
  expect(await sessionCollection('s-6')).toBe('login');
  expect(await sessionCollection('s-7')).toBe('login');
});

it('an unknown collection value makes the record unreadable', async () => {
  const { readSessionDestination, sessionCollection } = await import('../session-destination.js');
  const { destinationRecordFile } = await import('../spool-paths.js');
  await writeFile(destinationRecordFile('s-8'), JSON.stringify({ ...DEST, collection: 'other' }));

  expect(await readSessionDestination('s-8')).toBeNull();
  expect(await sessionCollection('s-8')).toBe('login');
});
