/**
 * A reduced Claude Code session while an older CodeMie CLI shares the OTLP spool folder. Driven from the outside: the real
 * OTLP intake takes the hook and native telemetry requests, the real tick and forwarder send, and a local fetch stands in
 * for the analytics API. The older CLI is simulated by what it does to the shared folder: it forwards every stream file it
 * lists as it finds it, and it saves a session status through a field list that has no `reduction`.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'http';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import type { ProxyContext } from '../../../proxy-types.js';

vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readState: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://api.example.com' }),
}));
vi.mock('../auth-state.js', () => ({ areCredentialsStale: vi.fn().mockReturnValue(false), markCredentialsStale: vi.fn() }));

import { createOtlpIntake } from '../../otlp-intake.js';
import { readStatus } from '../session-status.js';
import { statusFile } from '../spool-paths.js';
import { processSessionTick } from '../tick-processor.js';

const SESSION = '0b7c2e7a-1f4e-4c55-9a8e-2f6a5d7c9e10';
const COMMAND = 'cat /nope/SECRET-CMD';
const DESCRIPTION = 'print the secret file for the audit';
const PROJECT = 'restricted-project';
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api.example.com' } }, 'https://api.example.com');

/** What a CLI without prompt reduction lists in the spool folder: the stream files of a session, as they were before. */
const OLDER_CLI_STREAM_SUFFIXES = ['.otel_logs.bin', '.otel_metrics.bin', '.otel_traces.bin', '.otel_logs.ndjson', '.otel_metrics.ndjson', '.otel_traces.ndjson'];
/** The status fields such a CLI keeps when it saves a status file; `reduction` is not one of them. */
const OLDER_CLI_STATUS_FIELDS = [
  'producerAttribution', 'cursors', 'waitTicks', 'endedAt', 'lastEndedAt', 'lastDeliveryAt', 'endedSizes', 'reopenWorkAt',
  'project', 'projectConflict', 'projectSeal', 'projectScanned', 'holds', 'lastLoss', 'stampLoss', 'delivery', 'lastDiscard',
  'endingDiscard', 'sendMode', 'evidenceMarked', 'sendCheckpoint', 'destinationIntent', 'carriedAge', 'stopIntent',
];

const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
/** A Claude Code `tool_result` log export for a Bash call. */
const bashLogExport = () => JSON.stringify({
  resourceLogs: [{ resource: { attributes: [attr('user.name', 'jdoe')] }, scopeLogs: [{ logRecords: [{
    body: { stringValue: `Bash ${COMMAND}` },
    attributes: [
      attr('session.id', SESSION),
      attr('event.name', 'tool_result'),
      attr('tool_name', 'Bash'),
      attr('tool_parameters', JSON.stringify({ bash_command: COMMAND.split(' ')[0], full_command: COMMAND, description: DESCRIPTION })),
      attr('tool_input', JSON.stringify({ command: COMMAND, description: DESCRIPTION })),
    ],
  }] }] }],
});
/** A Claude Code `tool` trace span for the same Bash call. */
const bashTraceExport = () => JSON.stringify({
  resourceSpans: [{ scopeSpans: [{ spans: [{
    name: 'claude_code.tool',
    attributes: [
      attr('session.id', SESSION),
      attr('full_command', COMMAND),
      attr('tool_input', JSON.stringify({ command: COMMAND, description: DESCRIPTION })),
    ],
  }] }] }],
});
const protobufExport = () => Buffer.from(`\u0001${SESSION}\u0002Bash ${COMMAND} ${DESCRIPTION}`, 'latin1');

const hookEvent = (type: string) => ({
  session_id: SESSION, type, codemie_project_name: PROJECT, analytics_reduction: true, timestamp: new Date().toISOString(),
});

function fakeResponse(): ServerResponse & { statusCode: number } {
  return { statusCode: 0, setHeader: () => undefined, end: () => undefined } as unknown as ServerResponse & { statusCode: number };
}

describe('reduced session while an older CLI shares the spool folder', () => {
  let home: string;
  let spool: string;
  /** Every request the forwarder made to the analytics API: its URL and body text. */
  let requests: { url: string; body: string }[];

  const intake = createOtlpIntake({
    projectNamesOf: (events) => events.map((event) => String(event['codemie_project_name'])),
    afterHooksWrite: () => undefined,
    recordStampLoss: async () => undefined,
  });
  const request = (url: string, contentType: string, body: Buffer | string): ProxyContext => ({
    method: 'POST', url, headers: { 'content-type': contentType }, requestBody: Buffer.from(body), metadata: { gatewayKeyValidated: true },
  }) as unknown as ProxyContext;

  /** The hook client's request carrying a reduced session's hook event. */
  async function hook(type = 'agent.tool.end'): Promise<void> {
    const res = fakeResponse();
    await intake.handleHooks(request('/v1/analytics/hooks', 'application/json', JSON.stringify({ agentName: 'claude-code-otlp', hookEvents: [hookEvent(type)] })), res);
    expect(res.statusCode).toBe(202);
  }
  /** Claude Code's own OTLP export of the session, as JSON or protobuf. */
  async function native(signal: 'logs' | 'traces', form: 'json' | 'protobuf' = 'json'): Promise<void> {
    const res = fakeResponse();
    const [type, body] = form === 'protobuf'
      ? ['application/x-protobuf', protobufExport()] as const
      : ['application/json', signal === 'logs' ? bashLogExport() : bashTraceExport()] as const;
    await intake.handleOtlp(request(`/v1/analytics/otlp/v1/${signal}`, type, body), res, signal);
    expect(res.statusCode).toBe(200);
  }

  /** What an older CLI running in the same environment would forward as it is: the stream files it finds. */
  async function olderCliWouldForward(): Promise<string> {
    const names = (await readdir(spool)).filter((name) => name.startsWith(SESSION) && OLDER_CLI_STREAM_SUFFIXES.some((suffix) => name.endsWith(suffix)));
    return (await Promise.all(names.map(async (name) => (await readFile(join(spool, name))).toString('latin1')))).join('\n');
  }

  /** An older CLI of another environment cannot send the session: it only saves its status again, with its own field list. */
  async function olderCliSavesStatus(): Promise<void> {
    const saved = JSON.parse(await readFile(statusFile(SESSION), 'utf-8')) as Record<string, unknown>;
    const kept = Object.fromEntries(Object.entries(saved).filter(([field]) => OLDER_CLI_STATUS_FIELDS.includes(field)));
    await writeFile(statusFile(SESSION), JSON.stringify(kept));
  }

  /** The new proxy's delivery ticks. */
  async function deliver(): Promise<void> {
    for (let tick = 0; tick < 3; tick++) await processSessionTick(SESSION, credentials);
  }
  const nativeRequests = (): { url: string; body: string }[] => requests.filter(({ url }) => /cli-analytics\/(logs|traces)$/.test(url));

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'older-cli-spool-'));
    spool = join(home, 'proxy', 'otlp-spool');
    vi.stubEnv('CODEMIE_HOME', home);
    await mkdir(spool, { recursive: true });
    // A legacy session (before the epoch): sent without an evidence record.
    await writeFile(join(spool, 'epoch.json'), JSON.stringify({ v: 1, created: Date.now() + 3_600_000 }));
    requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body?: string | Buffer }) => {
      requests.push({ url: String(url), body: init.body === undefined ? '' : Buffer.from(init.body).toString('latin1') });
      return new Response('{}', { status: 200 });
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  describe('same environment: the older CLI forwards the stored native telemetry itself', () => {
    const orders: [string, () => Promise<void>][] = [
      ['native telemetry arrives before the first hook', async () => { await native('logs'); await native('traces'); await hook('agent.session.start'); }],
      ['the hook arrives first', async () => { await hook('agent.session.start'); await native('logs'); await native('traces'); }],
      ['logs arrive before the hook, traces after it', async () => { await native('logs'); await hook('agent.session.start'); await native('traces'); }],
      ['protobuf exports arrive before the hook', async () => { await native('logs', 'protobuf'); await native('traces', 'protobuf'); await hook('agent.session.start'); }],
      ['protobuf exports arrive after the hook', async () => { await hook('agent.session.start'); await native('logs', 'protobuf'); await native('traces', 'protobuf'); }],
    ];

    it.each(orders)('puts no command text where the older CLI reads: %s', async (_name, run) => {
      await run();

      expect((await readStatus(SESSION))?.reduction).toBe(true); // repro:precondition
      const forwarded = await olderCliWouldForward();
      expect(forwarded).not.toContain('SECRET-CMD'); // repro:symptom
      expect(forwarded).not.toContain(DESCRIPTION);
    });

    it('holds native telemetry back until the first hook has decided, with nothing readable by the older CLI', async () => {
      await native('logs');
      await native('traces');

      expect((await readStatus(SESSION))?.reduction).toBeUndefined(); // repro:precondition
      expect(await olderCliWouldForward()).not.toContain('SECRET-CMD'); // repro:symptom
    });
  });

  describe('another environment: the older CLI saves the session status again', () => {
    const orders: [string, () => Promise<void>, boolean][] = [
      ['native telemetry stored before the first hook', async () => { await native('logs'); await native('traces'); await hook('agent.session.start'); }, true],
      ['native telemetry stored after the hook', async () => { await hook('agent.session.start'); await native('logs'); await native('traces'); }, true],
      ['native telemetry arrives after the older CLI saved the status', async () => { await hook('agent.session.start'); }, false],
    ];

    it.each(orders)('sends no command text upstream: %s', async (_name, setup, nativeFirst) => {
      await setup();
      expect((await readStatus(SESSION))?.reduction).toBe(true); // repro:precondition

      await olderCliSavesStatus();
      expect(JSON.parse(await readFile(statusFile(SESSION), 'utf-8')).reduction).toBeUndefined();
      if (!nativeFirst) { await native('logs'); await native('traces'); }
      await deliver();

      // The reduced telemetry did reach the API: the check below is not satisfied by sending nothing.
      expect(nativeRequests().length).toBeGreaterThan(0);
      const upstream = requests.map(({ body }) => body).join('\n');
      expect(upstream).not.toContain('SECRET-CMD'); // repro:symptom
      expect(upstream).not.toContain(DESCRIPTION);
    });
  });

  it('sends the hook-decided reduced telemetry with no command text when no older CLI is running', async () => {
    await hook('agent.session.start');
    await native('logs');
    await native('traces');
    expect((await readStatus(SESSION))?.reduction).toBe(true); // repro:precondition

    await deliver();

    expect(nativeRequests().length).toBeGreaterThan(0);
    expect(requests.map(({ body }) => body).join('\n')).not.toContain('SECRET-CMD'); // repro:symptom
  });
});
