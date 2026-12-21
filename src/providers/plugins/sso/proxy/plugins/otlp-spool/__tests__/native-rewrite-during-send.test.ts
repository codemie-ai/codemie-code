/**
 * A session that turns reduction on while this process is sending its native telemetry: the real tick, forwarder, spool
 * and session lock over a temp home, with a local fetch standing in for the analytics API.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://api.example.com' }),
}));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: vi.fn().mockReturnValue(false), markCredentialsStale: vi.fn() }));

import { appendNativeTelemetry } from '../native-telemetry.js';
import { appendSpool } from '../spool-io.js';
import { createStatus, readStatus, writeStatus } from '../session-status.js';
import { processSessionTick } from '../tick-processor.js';

const SESSION = 'sess-1';
const SECRET = 'echo private';
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api.example.com' } }, 'https://api.example.com');

/** An OTLP/JSON export the reduction shortens by its command text; `marker` survives in the session id. */
const nativeLine = (marker: string): string =>
  JSON.stringify({
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
      { key: 'session.id', value: { stringValue: `${SESSION}-${marker}` } },
      { key: 'tool_parameters', value: { stringValue: JSON.stringify({ skill_name: 'review', bash_command: SECRET.repeat(20) }) } },
    ] }] }] }],
  }) + '\n';

const hook = (type: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type, session_id: SESSION, codemie_project_name: 'A', ...extra }) }) + '\n';

describe('reduction turned on during this process\'s own send', () => {
  let home: string;
  const at = (name: string): string => join(home, 'proxy', 'otlp-spool', `${SESSION}.${name}`);
  /** Bodies of the native log exports the API accepted, in order. */
  let sent: string[];
  /** Runs inside the first native request, before it is answered. */
  let duringFirstSend: undefined | (() => Promise<void>);
  let answer: number;

  const turnOn = async (): Promise<void> => {
    await appendSpool(SESSION, 'hooks', hook('agent.tool.end', { analytics_reduction: true }), ['A'], { reduced: true });
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'native-rewrite-send-'));
    vi.stubEnv('CODEMIE_HOME', home);
    await mkdir(join(home, 'proxy', 'otlp-spool'), { recursive: true });
    // A legacy session (before the epoch): sent without an evidence record.
    await writeFile(join(home, 'proxy', 'otlp-spool', 'epoch.json'), JSON.stringify({ v: 1, created: Date.now() + 3_600_000 }));
    sent = [];
    answer = 200;
    duringFirstSend = undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string | Buffer }) => {
      const body = String(init.body);
      if (!body.includes('resourceLogs') && !body.includes('pb-')) return new Response('{}', { status: 200 });
      const during = duringFirstSend;
      duringFirstSend = undefined;
      if (during) await during();
      if (answer < 300) sent.push(body);
      return new Response('{}', { status: answer });
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('keeps the cursor inside the rewritten file, sends the rest reduced and loses no record', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two', 'three']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    duringFirstSend = turnOn;

    await processSessionTick(SESSION, credentials);

    // Only the request already on the wire was unreduced; its record is acknowledged, the rest waits, reduced.
    expect(sent).toHaveLength(1);
    const status = await readStatus(SESSION);
    expect(status?.cursors.logsJson).toBe(Buffer.byteLength(nativeLine('one')));
    expect(status?.nativeRewriteOwed).toBeUndefined();
    const tail = (await readFile(at('otel_logs.ndjson'))).subarray(status!.cursors.logsJson).toString();
    expect(tail).toContain('two');
    expect(tail).toContain('three');
    expect(tail).not.toContain(SECRET);

    await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('four'));
    await processSessionTick(SESSION, credentials);

    expect(sent.slice(1).join('')).not.toContain(SECRET);
    expect(sent.map((body) => /sess-1-(\w+)/.exec(body)?.[1])).toEqual(['one', 'two', 'three', 'four']);
    expect((await readStatus(SESSION))?.cursors.logsJson).toBe((await stat(at('otel_logs.ndjson'))).size);
  });

  it('keeps a protobuf cursor inside the file', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-first'));
    duringFirstSend = async () => {
      await appendNativeTelemetry(SESSION, 'logs', Buffer.from('pb-second'));
      await turnOn();
    };

    await processSessionTick(SESSION, credentials);

    expect((await readFile(at('otel_logs.bin'))).toString()).toBe('pb-first');
    expect((await readStatus(SESSION))?.cursors.logs).toBe(Buffer.byteLength('pb-first'));
  });

  it('moves the end of a failed range with the rewrite, so its expiry cannot land inside a later record', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    for (const marker of ['one', 'two']) await appendNativeTelemetry(SESSION, 'logsJson', nativeLine(marker));
    answer = 500;
    duringFirstSend = turnOn;

    await processSessionTick(SESSION, credentials);

    const status = await readStatus(SESSION);
    const [first] = (await readFile(at('otel_logs.ndjson'), 'utf-8')).split('\n');
    expect(status?.cursors.logsJson).toBe(0);
    expect(status?.delivery?.logsJson).toMatchObject({ cursor: 0, end: Buffer.byteLength(first) + 1 });
  });

  it('runs a rewrite left owed by a tick that crashed', async () => {
    await appendSpool(SESSION, 'hooks', hook('agent.session.start'), ['A']);
    await appendNativeTelemetry(SESSION, 'logsJson', nativeLine('one'));
    const status = (await readStatus(SESSION)) ?? createStatus();
    await writeStatus(SESSION, { ...status, reduction: true, nativeRewriteOwed: true });
    answer = 500;

    await processSessionTick(SESSION, credentials);

    expect(await readFile(at('otel_logs.ndjson'), 'utf-8')).not.toContain(SECRET);
    expect((await readStatus(SESSION))?.nativeRewriteOwed).toBeUndefined();
  });
});
