/**
 * The spool sweep (`sweep.ts`): real spool files in a temp root and real evidence records in a temp CodeMie home.
 * @group unit
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const OWN = { project: 'Proj Own', environmentUrl: 'https://own.example.com', owner: 'a@example.com' };
const OTHER = { project: 'Proj Other', environmentUrl: 'https://other.example.com', owner: 'b@example.com' };
const DAY_MS = 86_400_000;

let base = '';
let home = '';

async function segmentOf(dest: { environmentUrl: string; owner: string }): Promise<string> {
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  return spoolSegment(dest);
}

/** A session with undelivered hook data inside `segment`, with its status and its destination record. */
async function seedUndelivered(sessionId: string, dest: typeof OTHER): Promise<string> {
  const segment = await segmentOf(dest);
  const dir = join(base, segment);
  await mkdir(dir, { recursive: true });
  const event = { type: 'agent.tool.end', session_id: sessionId };
  await writeFile(join(dir, `${sessionId}.hooks.ndjson`), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) })}\n`);
  const { createStatus, writeStatus } = await import('../session-status.js');
  const { withSpoolSegment } = await import('../spool-paths.js');
  await withSpoolSegment(segment, () => writeStatus(sessionId, createStatus()));
  await writeFile(join(base, `${sessionId}.destination.json`), JSON.stringify(dest));
  return dir;
}

beforeEach(async () => {
  vi.resetModules();
  base = await mkdtemp(join(tmpdir(), 'otlp-sweep-'));
  home = await mkdtemp(join(tmpdir(), 'otlp-sweep-home-'));
  vi.stubEnv('CODEMIE_HOME', home);
  const { useSpoolRoot } = await import('../spool-paths.js');
  useSpoolRoot(base);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

it('S1 CR-048: an undelivered session in another segment keeps its evidence record', async () => {
  await seedUndelivered('s-other', OTHER);
  const { evidenceDir } = await import('@/agents/core/evidence/record-store.js');
  const dir = evidenceDir();
  await mkdir(dir, { recursive: true });
  const record = `${'a'.repeat(64)}.json`;
  const idle = Date.now() - 100 * DAY_MS; // past the record idle limit
  await writeFile(join(dir, record), JSON.stringify({ session_id: 's-other', last_used: idle }));
  await utimes(join(dir, record), new Date(idle), new Date(idle));

  const { sweepSpool } = await import('../sweep.js');
  await sweepSpool(await segmentOf(OWN));

  expect(await readdir(dir)).toContain(record);
});

it('S1 CR-048: a new record\'s eviction pass also keeps the record of an undelivered session in another segment', async () => {
  await seedUndelivered('s-other', OTHER);
  const { pendingSpoolSessionIds } = await import('../sweep.js');

  expect(await pendingSpoolSessionIds()).toContain('s-other');
});
