/**
 * Integration: the price rates the CLI sends with a session's usage, and the id of a re-sent session summary.
 *
 * Real components: the Claude transcript passes (`openMainTranscriptPass`, with its `price_meta` attach and refresh), the
 * LiteLLM price table and `buildPriceMeta`, the Claude event-id templates (`buildClaudeEventId`), the hook adapter base class
 * (`OtlpAgentAdapter`: field limits, `buildEvent`, the event id call site), the hook client (`forwardOtlpEventsToSpool`), the
 * proxy's OTLP ingest (`OtlpPlugin`), the on-disk spool and the real forwarder (`forwardSession`). Faked, as the external
 * boundaries: `fetch` (it records what would reach the backend and what the hook client sends to the local daemon, and
 * routes the latter into the real ingest), the daemon state read (no daemon process runs), the hook credential lookup
 * (no SSO login exists) and, for the changed-rates scenario only, the LiteLLM rate of one model (a mutable multiplier
 * stands in for a newer price file). The spool and the transcript parse state live in an isolated CODEMIE_HOME.
 *
 * Sessions: one with three requests (two priced models and one the price table does not know) and a Stop hook; one whose
 * Stop hook fires three times over an unchanged transcript, the third time after the input rate of its model changed.
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
const backendPolicy = new BackendPolicy();
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setupTestIsolation } from '../helpers/test-isolation.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

const mocks = vi.hoisted(() => ({
  readState: vi.fn(),
}));

/** Scales the `input` rate of every model the price table resolves; 1 leaves the table as shipped. */
const rateDrift = vi.hoisted(() => ({ inputFactor: 1 }));

vi.mock('../../src/cli/commands/proxy/daemon-manager.js', async () => ({
  ...(await vi.importActual<typeof import('../../src/cli/commands/proxy/daemon-manager.js')>(
    '../../src/cli/commands/proxy/daemon-manager.js'
  )),
  readState: mocks.readState,
}));
vi.mock('../../src/agents/core/hook-credentials.js', () => ({
  resolveHookCredentials: vi.fn(async () => null),
}));
vi.mock('../../src/utils/pricing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/pricing.js')>();
  return {
    ...actual,
    resolvePrice: (model: string): ReturnType<typeof actual.resolvePrice> => {
      const hit = actual.resolvePrice(model);
      if (!hit || rateDrift.inputFactor === 1 || typeof hit.perToken.input !== 'number') {
        return hit;
      }
      return { ...hit, perToken: { ...hit.perToken, input: hit.perToken.input * rateDrift.inputFactor } };
    },
  };
});

import { OtlpAgentAdapter, type ForwardDecision, type OtlpHookContext } from '../../src/agents/core/OtlpAgentAdapter.js';
import { buildClaudeEventId } from '../../src/agents/plugins/claude-code-otlp/claude-code-otlp.event-id.js';
import { openMainTranscriptPass } from '../../src/agents/plugins/claude-code-otlp/transcript/orchestrator.js';
import { forwardOtlpEventsToSpool } from '../../src/agents/plugins/utils.js';
import { toSSOAuth } from '../../src/providers/plugins/sso/auth/selection.js';
import { OtlpPlugin } from '../../src/providers/plugins/sso/proxy/plugins/otlp.plugin.js';
import { forwardSession } from '../../src/providers/plugins/sso/proxy/plugins/otlp-spool/forwarder.js';
import type { ProxyContext } from '../../src/providers/plugins/sso/proxy/proxy-types.js';
import type { ProxyHTTPClient } from '../../src/providers/plugins/sso/proxy/proxy-http-client.js';

// The price table as shipped, never the drifted one.
const actualPricing = await vi.importActual<typeof import('../../src/utils/pricing.js')>('../../src/utils/pricing.js');

// A git hook (lint-staged under pre-commit) exports GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, … which would point the
// git calls of this file at the outer repository instead of the temp one.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
  delete process.env[key];
}

const PROJECT = 'integration-project';
const PROXY_URL = 'http://proxy.local.test';
const BACKEND_URL = 'https://backend.example.test';
const GATEWAY_KEY = 'gateway-key-for-test';
const HOOK_AGENT_NAME = 'claude-code-otlp';

const SONNET = 'claude-sonnet-4-5-20250929';
const HAIKU = 'claude-haiku-4-5-20251001';
const UNPRICED = 'totally-unknown-model';

const SESSIONS = {
  usage: '5a6b7c8d-1111-4a22-8b33-444455556666',
  summary: '6b7c8d9e-2222-4b33-9c44-555566667777',
} as const;

const SUMMARY_ID = /^agent\.session\.summary:[0-9a-f-]{36}:summary:incremental:2026-10-01T00:00:01\.000Z:([0-9a-f]{12})$/;

interface HookInput {
  cwd: string;
  sessionId: string;
  transcriptPath: string;
}

interface CapturedRequest {
  url: string;
  body: string;
}

type WireEvent = Record<string, unknown>;

interface WirePriceMeta {
  version: number;
  source: string;
  source_date: string;
  models: Record<string, Record<string, number>>;
}

/** The hook flow with the real Claude transcript pass and event ids; only the agent-specific parts are minimal. */
class StopHookAdapter extends OtlpAgentAdapter<HookInput> {
  readonly name = HOOK_AGENT_NAME;

  protected parseHookInput(raw: string): HookInput | null {
    return JSON.parse(raw) as HookInput;
  }
  protected extractHookContext(input: HookInput): OtlpHookContext {
    return { cwd: input.cwd, sessionId: input.sessionId };
  }
  protected async isTracked(): Promise<boolean> {
    return true;
  }
  protected async evaluate(input: HookInput): Promise<ForwardDecision> {
    const pass = await openMainTranscriptPass(input.sessionId, input.transcriptPath, 'Stop');
    return { decision: 'forward', payload: pass.events, finalize: pass.finalize };
  }
  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return { platform: 'test-platform' };
  }
  protected resolveEventType(): string {
    return 'agent.event';
  }
  protected buildEventId(
    event: Record<string, unknown>,
    payload: Record<string, unknown>,
    timestamp: string,
    options?: { reduced: boolean }
  ): string {
    return buildClaudeEventId(event, payload, timestamp, options);
  }
}

interface RecordedResponse {
  res: ServerResponse;
  status: () => number;
  ended: () => boolean;
  body: () => Buffer;
}

/** A `ServerResponse` stand-in with what the ingest handlers use: `statusCode`, `setHeader` and `end`. */
function fakeServerResponse(): RecordedResponse {
  const chunks: Buffer[] = [];
  let ended = false;
  const res = {
    statusCode: 0,
    setHeader: () => res,
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      ended = true;
      return res;
    },
  };
  return {
    res: res as unknown as ServerResponse,
    status: () => res.statusCode,
    ended: () => ended,
    body: () => Buffer.concat(chunks),
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function ndjson(body: string): WireEvent[] {
  return body
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WireEvent);
}

/** One Claude transcript line holding a finished API response of `model`. */
function usageLine(sessionId: string, n: number, model: string): string {
  return JSON.stringify({
    gitBranch: 'main',
    cwd: '/repo',
    timestamp: `2026-10-01T00:00:0${n}.000Z`,
    uuid: `${sessionId}-u${n}`,
    message: {
      id: `msg-${sessionId}-${n}`,
      role: 'assistant',
      model,
      stop_reason: '',
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0,
        service_tier: 'standard',
        speed: 'standard',
        inference_geo: '',
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      },
    },
  });
}

/** Every key of a JSON value, at any depth. */
function allKeys(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(allKeys);
  }
  if (typeof node === 'object' && node !== null) {
    return Object.entries(node).flatMap(([key, value]) => [key, ...allKeys(value)]);
  }
  return [];
}

/** The shipped LiteLLM rates of a model, as `price_meta` reports them. */
function shippedRates(model: string): Record<string, number> {
  const perToken = actualPricing.resolvePrice(model)?.perToken ?? {};
  const rates: Record<string, number> = {};
  for (const field of ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h'] as const) {
    const value = perToken[field];
    if (typeof value === 'number') {
      rates[field] = value;
    }
  }
  return rates;
}

describe('analytics price rates: what leaves the machine', () => {
  setupTestIsolation();

  const backendRequests: CapturedRequest[] = [];
  const workspaces: TempWorkspace[] = [];
  const savedEnv = {
    project: process.env.CODEMIE_PROJECT,
    pinned: process.env.CLAUDE_PROJECT_DIR,
  };
  let repo: TempWorkspace;

  /** Real ingest, reached the way the hook client reaches it: over the (stubbed) local daemon URL. */
  async function ingestLocally(path: string, headers: Headers, body: string): Promise<Response> {
    const interceptor = new OtlpPlugin().createInterceptor({} as never);
    const recorded = fakeServerResponse();
    const ctx = {
      requestId: 'req-1',
      sessionId: 'proxy-session',
      agentName: HOOK_AGENT_NAME,
      method: 'POST',
      url: path,
      headers: { 'content-type': headers.get('content-type') ?? '' },
      requestBody: Buffer.from(body),
      requestStartTime: 0,
      metadata: { gatewayKeyValidated: headers.get('authorization') === `Bearer ${GATEWAY_KEY}` },
    } as ProxyContext;
    if (!interceptor.handleRequest) {
      throw new Error('OtlpPlugin interceptor has no handleRequest');
    }
    await interceptor.handleRequest(ctx, {} as IncomingMessage, recorded.res, {} as ProxyHTTPClient);
    if (!recorded.ended() || recorded.status() === 0) {
      throw new Error(`ingest of ${path} did not answer (status ${recorded.status()}, ended: ${recorded.ended()})`);
    }
    const answer = recorded.body();
    return new Response(answer.length > 0 ? answer : null, { status: recorded.status() });
  }

  /** One Stop hook of `sessionId`, as the plugin runs it: the transcript pass, the shared build, the spool. */
  async function stopHook(sessionId: string, transcriptPath: string): Promise<void> {
    await new StopHookAdapter().processOtlpEvent(JSON.stringify({ cwd: repo.path, sessionId, transcriptPath }), {
      policy: backendPolicy,
      ensureOtlpProxy: async () => {},
      forwardOtlpEventsToSpool,
    });
  }

  function writeTranscript(sessionId: string, models: string[]): string {
    const folder = createTempWorkspace('codemie-price-meta-transcript-');
    workspaces.push(folder);
    const dir = join(folder.path, 'projects');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sessionId}.jsonl`);
    writeFileSync(file, models.map((model, i) => usageLine(sessionId, i + 1, model) + '\n').join(''), 'utf-8');
    return file;
  }

  beforeAll(async () => {
    process.env.CODEMIE_PROJECT = PROJECT;
    delete process.env.CLAUDE_PROJECT_DIR;
    mocks.readState.mockResolvedValue({ url: PROXY_URL, targetUrl: BACKEND_URL, gatewayKey: GATEWAY_KEY });
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? '');
      if (url.startsWith(PROXY_URL)) {
        return ingestLocally(url.slice(PROXY_URL.length), headers, body);
      }
      backendRequests.push({ url, body });
      return new Response(null, { status: 200 });
    });

    repo = createTempWorkspace('codemie-price-meta-repo-');
    workspaces.push(repo);
    git(repo.path, 'init', '-q');
    git(repo.path, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(repo.path, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');

    // Session 1: three requests of three models in one transcript, one Stop hook.
    await stopHook(SESSIONS.usage, writeTranscript(SESSIONS.usage, [SONNET, HAIKU, UNPRICED]));

    // Session 2: the same Stop hook fires twice over an unchanged transcript, then once more after a rate changed.
    const summaryTranscript = writeTranscript(SESSIONS.summary, [SONNET]);
    await stopHook(SESSIONS.summary, summaryTranscript);
    await stopHook(SESSIONS.summary, summaryTranscript);
    rateDrift.inputFactor = 2;
    try {
      await stopHook(SESSIONS.summary, summaryTranscript);
    } finally {
      rateDrift.inputFactor = 1;
    }

    // The real forwarder drains each session's spool to the (recorded) backend.
    const auth = toSSOAuth({ type: 'cookie', record: { cookies: { codemie_access_token: 'fake-token' }, apiUrl: BACKEND_URL } }, BACKEND_URL);
    for (const sessionId of Object.values(SESSIONS)) {
      await forwardSession(sessionId, false, auth);
    }
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    for (const workspace of workspaces) workspace.cleanup();
    for (const [key, value] of [['CODEMIE_PROJECT', savedEnv.project], ['CLAUDE_PROJECT_DIR', savedEnv.pinned]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const forwarded = (sessionId: string): WireEvent[] =>
    backendRequests
      .filter((request) => request.url.endsWith('/event-hooks'))
      .flatMap((request) => ndjson(request.body))
      .filter((event) => event['session_id'] === sessionId);

  const ofType = (events: WireEvent[], type: string): WireEvent[] => events.filter((event) => event['type'] === type);

  // @case cli-analytics-cost-computed-cli_TC_001
  describe('the usage requests of a session', () => {
    it('sends every request and the summary of the session', () => {
      const events = forwarded(SESSIONS.usage);
      expect(ofType(events, 'agent.usage.request').map((event) => event['model']).sort()).toEqual([HAIKU, SONNET, UNPRICED].sort());
      expect(ofType(events, 'agent.session.summary')).toHaveLength(1);
    });

    it('puts price_meta on exactly one usage request, keyed by the priced models and carrying the shipped LiteLLM rates', () => {
      const withMeta = ofType(forwarded(SESSIONS.usage), 'agent.usage.request').filter((event) => 'price_meta' in event);
      expect(withMeta).toHaveLength(1);

      const meta = withMeta[0]['price_meta'] as WirePriceMeta;
      expect(meta.version).toBe(1);
      expect(meta.source).toBe('litellm');
      expect(meta.source_date).toBe(actualPricing.priceSourceDate());
      expect(Object.keys(meta.models), 'sorted priced models only, the unknown one is left out').toEqual([HAIKU, SONNET]);
      for (const model of [HAIKU, SONNET]) {
        expect(meta.models[model]).toEqual(shippedRates(model));
        expect(meta.models[model].input, `${model} input rate`).toBeGreaterThan(0);
        expect(meta.models[model].output, `${model} output rate`).toBeGreaterThan(meta.models[model].input);
      }
    });

    it('sends the same models on the session summary', () => {
      const [summary] = ofType(forwarded(SESSIONS.usage), 'agent.session.summary');
      const meta = summary['price_meta'] as WirePriceMeta;
      expect(Object.keys(meta.models)).toEqual([HAIKU, SONNET]);
      expect(meta.models[SONNET]).toEqual(shippedRates(SONNET));
    });

    it('never sends a cost, on any event of the session or inside price_meta', () => {
      const events = forwarded(SESSIONS.usage);
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(allKeys(event).filter((key) => /cost/i.test(key)), `${String(event['type'])} carries a cost field`).toEqual([]);
      }
    });
  });

  // @case cli-analytics-cost-computed-cli_TC_003
  describe('a session summary sent again', () => {
    const summaries = (): WireEvent[] => ofType(forwarded(SESSIONS.summary), 'agent.session.summary');
    const discriminator = (event: WireEvent): string => {
      const match = SUMMARY_ID.exec(String(event['event_id']));
      expect(match, `summary id ${String(event['event_id'])}`).not.toBeNull();
      return (match as RegExpExecArray)[1];
    };

    it('reaches the backend once per Stop hook, each with price_meta', () => {
      const events = summaries();
      expect(events).toHaveLength(3);
      for (const event of events) {
        expect(Object.keys((event['price_meta'] as WirePriceMeta).models)).toEqual([SONNET]);
      }
    });

    it('keeps the event_id when the re-sent summary carries equal rates', () => {
      const [first, second] = summaries();
      expect(second['price_meta']).toEqual(first['price_meta']);
      expect(second['event_id']).toBe(first['event_id']);
    });

    it('gives the summary a new event_id when a rate changed', () => {
      const [first, , third] = summaries();
      const before = (first['price_meta'] as WirePriceMeta).models[SONNET];
      const after = (third['price_meta'] as WirePriceMeta).models[SONNET];

      expect(after.input).toBe(before.input * 2);
      expect(after.output).toBe(before.output);
      expect(third['event_id']).not.toBe(first['event_id']);
      expect(discriminator(third)).not.toBe(discriminator(first));
    });
  });
});
