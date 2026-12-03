/**
 * The destination record of a session (`session-destination.ts`): real files in a temp spool root; only `writeFile` is
 * wrapped, to interrupt one write part-way.
 * @group unit
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const io = vi.hoisted(() => ({ failNext: false }));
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
  };
});
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const DEST = { project: 'Proj A', environmentUrl: 'https://env.example.com', owner: 'a@example.com' };
let root = '';

beforeEach(async () => {
  vi.resetModules();
  io.failNext = false;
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
