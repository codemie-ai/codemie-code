/**
 * Held native telemetry in the forwarder tick: the real tick, spool and session lock over a temp home; every request
 * fails, so what a settle wrote stays in the spool to be read.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://api.example.com' }),
}));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: vi.fn().mockReturnValue(false), markCredentialsStale: vi.fn() }));

import { appendNativeTelemetry } from '../native-telemetry.js';
import { createStatus, readStatus, writeStatus } from '../session-status.js';
import { processSessionTick } from '../tick-processor.js';

const SESSION = 'sess-1';
const SECRET = 'echo private';
const HOUR = 3_600_000;
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api.example.com' } }, 'https://api.example.com');
const LINE = JSON.stringify({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
    { key: 'tool_parameters', value: { stringValue: JSON.stringify({ skill_name: 'review', bash_command: SECRET }) } },
  ] }] }] }],
}) + '\n';

describe('processSessionTick — held native telemetry', () => {
  let home: string;
  const at = (name: string): string => join(home, 'proxy', 'otlp-spool', `${SESSION}.${name}`);
  const held = (): string => at('otel_logs.ndjson.held');

  /** Held data only, as an older CLI's sweep leaves it: the status is gone, the held file (written `ageMs` ago) is not. */
  async function heldWithoutStatus(ageMs: number): Promise<number> {
    expect(await appendNativeTelemetry(SESSION, 'logsJson', LINE)).toBe('held');
    await unlink(at('status'));
    const writtenAt = Date.now() - ageMs;
    await utimes(held(), new Date(writtenAt), new Date(writtenAt));
    return writtenAt;
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'held-native-tick-'));
    vi.stubEnv('CODEMIE_HOME', home);
    await mkdir(join(home, 'proxy', 'otlp-spool'), { recursive: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('releases data left held once the decision is known', async () => {
    await appendNativeTelemetry(SESSION, 'logsJson', LINE);
    await writeStatus(SESSION, { ...createStatus(), reduction: true, projectScanned: true });

    await processSessionTick(SESSION, credentials);

    expect(existsSync(held())).toBe(false);
    const stored = await readFile(at('otel_logs.ndjson'), 'utf-8');
    expect(stored).toContain('review');
    expect(stored).not.toContain(SECRET);
  });

  it('gives a session with only held files its status back, the hold still counted from the held data', async () => {
    const writtenAt = await heldWithoutStatus(HOUR);

    await processSessionTick(SESSION, credentials);

    expect(existsSync(held())).toBe(true);
    const since = (await readStatus(SESSION))?.unboundSince ?? 0;
    expect(Math.abs(since - writtenAt)).toBeLessThan(2_000);
  });

  it('settles it at once when the hold window passed before the status was lost', async () => {
    await heldWithoutStatus(25 * HOUR);

    await processSessionTick(SESSION, credentials);

    expect(existsSync(held())).toBe(false);
    expect((await readStatus(SESSION))?.reductionSettled).toBe(true);
  });

  it('releases it reduced when the reduction marker outlived the status', async () => {
    await heldWithoutStatus(HOUR);
    await writeFile(at('reduction'), '');

    await processSessionTick(SESSION, credentials);

    expect(existsSync(held())).toBe(false);
    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
  });

  it('leaves a status that cannot be parsed alone', async () => {
    await heldWithoutStatus(25 * HOUR);
    await writeFile(at('status'), '{ torn');

    await processSessionTick(SESSION, credentials);

    expect(await readFile(at('status'), 'utf-8')).toBe('{ torn');
    expect(existsSync(held())).toBe(true);
  });
});
