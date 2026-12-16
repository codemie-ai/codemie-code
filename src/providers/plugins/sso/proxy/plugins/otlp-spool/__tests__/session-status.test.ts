import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const io = vi.hoisted(() => ({ root: '' }));
vi.mock('../spool-paths.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spoolRoot: () => io.root,
  statusFile: (sessionId: string) => join(io.root, `${sessionId}.status`),
}));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

beforeEach(async () => { io.root = await mkdtemp(join(tmpdir(), 'status-delivery-')); });
afterEach(async () => { await rm(io.root, { recursive: true, force: true }); });

const discard = { reason: 'session_project_conflict', stream: 'hooks' as const, bytes: 4, at: 1 };

it('records the accepted delivery time with the cursor advance, and a later session end keeps it', async () => {
  const { advanceCursor, ensureStatus, markSessionEnded, readStatus } = await import('../session-status.js');
  await ensureStatus('s1');
  await advanceCursor('s1', 'hooks', 10, undefined, 1_700_000_000_000);
  expect((await readStatus('s1'))?.lastDeliveryAt).toBe(1_700_000_000_000);
  await markSessionEnded('s1');
  expect((await readStatus('s1'))?.lastDeliveryAt).toBe(1_700_000_000_000);
});

it('leaves it unset for a discard without an accepted time and for a bare advance', async () => {
  const { advanceCursor, ensureStatus, readStatus } = await import('../session-status.js');
  await ensureStatus('discarded');
  await ensureStatus('bare');
  await advanceCursor('discarded', 'hooks', 10, discard);
  await advanceCursor('bare', 'hooks', 10);
  expect((await readStatus('discarded'))?.lastDeliveryAt).toBeUndefined();
  expect((await readStatus('bare'))?.lastDeliveryAt).toBeUndefined();
});

it('parses a status file without the field with it undefined, and drops a value that is not a positive number', async () => {
  const { readStatus } = await import('../session-status.js');
  await writeFile(join(io.root, 'old.status'), JSON.stringify({ cursors: { hooks: 3 }, waitTicks: 0 }));
  await writeFile(join(io.root, 'bad.status'), JSON.stringify({ cursors: { hooks: 3 }, waitTicks: 0, lastDeliveryAt: -2 }));
  expect((await readStatus('old'))?.lastDeliveryAt).toBeUndefined();
  expect((await readStatus('bad'))?.lastDeliveryAt).toBeUndefined();
});
