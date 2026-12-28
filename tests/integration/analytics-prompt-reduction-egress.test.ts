/**
 * Integration: what leaves the machine when analytics prompt reduction is on, and that it is unchanged when it is off.
 *
 * Real components: the hook adapter base class (`OtlpAgentAdapter`, its reduction decision, `buildEvent` and the
 * sticky per-session marker), the hook client (`forwardOtlpEventsToSpool`), the proxy's OTLP ingest (`OtlpPlugin`, JSON
 * and protobuf routes), the on-disk spool and the real forwarder (`forwardSession`), and git branch and remote
 * detection against real temporary repositories. Faked, as the external boundaries: `fetch` (it records what would
 * reach the backend and what the hook client sends to the local daemon, and routes the latter into the real ingest), the
 * daemon state read (no daemon process runs) and the hook credential lookup (no SSO login exists). The spool, the
 * reduced-session markers and the global setting live in an isolated CODEMIE_HOME.
 *
 * Sessions: setting off; project flag on (with a later hook from an unflagged folder, which stays reduced); another
 * project unflagged while the first one is flagged; global flag on. Each runs two prompts and a tool event.
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
const backendPolicy = new BackendPolicy();
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setupTestIsolation, getTestHome } from '../helpers/test-isolation.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

const mocks = vi.hoisted(() => ({
  readState: vi.fn(),
}));

vi.mock('../../src/cli/commands/proxy/daemon-manager.js', async () => ({
  ...(await vi.importActual<typeof import('../../src/cli/commands/proxy/daemon-manager.js')>(
    '../../src/cli/commands/proxy/daemon-manager.js'
  )),
  readState: mocks.readState,
}));
vi.mock('../../src/agents/core/hook-credentials.js', () => ({
  resolveHookCredentials: vi.fn(async () => null),
}));

import { OtlpAgentAdapter, type ForwardDecision, type OtlpHookContext } from '../../src/agents/core/OtlpAgentAdapter.js';
import { forwardOtlpEventsToSpool } from '../../src/agents/plugins/utils.js';
import { extractRepository } from '../../src/utils/paths.js';
import { logger } from '../../src/utils/logger.js';
import { toSSOAuth } from '../../src/providers/plugins/sso/auth/selection.js';
import { OtlpPlugin } from '../../src/providers/plugins/sso/proxy/plugins/otlp.plugin.js';
import { forwardSession } from '../../src/providers/plugins/sso/proxy/plugins/otlp-spool/forwarder.js';
import { resetProtobufDropLog } from '../../src/providers/plugins/sso/proxy/plugins/otlp-spool/protobuf-drop.js';
import { streamFile } from '../../src/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import type { ProxyContext } from '../../src/providers/plugins/sso/proxy/proxy-types.js';
import type { ProxyHTTPClient } from '../../src/providers/plugins/sso/proxy/proxy-http-client.js';

const PROJECT = 'integration-project';
const PROXY_URL = 'http://proxy.local.test';
const BACKEND_URL = 'https://backend.example.test';
const GATEWAY_KEY = 'gateway-key-for-test';
const HOOK_AGENT_NAME = 'claude-code-otlp';
const DAEMON_HOOKS_PATH = '/v1/analytics/hooks';

// Free text that must never leave a reduced session; every one is spelled with a word in SECRET_WORDS.
const SECRET_WORDS = ['acme', 'payroll'];
const PROMPT_ONE = '/sdlc-factory:sdlc-standard TRK-123 fix the acme payroll bug';
const PROMPT_TWO = 'see TRK-456 and !78 about the acme payroll rollout';
const COMMAND_PHRASES = /^\/sdlc-factory:sdlc-standard TRK-123 · (Put sdlc-standard on the job|Handed it over to sdlc-standard|Let sdlc-standard run the show)$/;
const TOOL_COMMAND = 'ls ~/acme-payroll';
const TOOL_RESPONSE = 'listing of the acme payroll folder';
const DESCRIPTION = 'List the acme payroll files';
const TITLE = 'Acme payroll fix';
const FILE_PATH = '/home/dev/acme/payroll.ts';
const ERROR_TEXT = 'acme payroll failed to load';
const PLAIN_BRANCH = 'feature/acme-onboarding';
const TICKET_BRANCH = 'feature/TRK-123-acme-onboarding';

const SESSIONS = {
  off: '0a1b2c3d-1111-4a22-8b33-444455556666',
  project: '1b2c3d4e-2222-4b33-9c44-555566667777',
  other: '2c3d4e5f-3333-4c44-ac55-666677778888',
  global: '3d4e5f60-4444-4d55-bc66-777788889999',
  proto: '4e5f6071-5555-4e66-8c77-88889999aaaa',
} as const;
type Scenario = 'off' | 'project' | 'other' | 'global';
const SCENARIOS: Scenario[] = ['off', 'project', 'other', 'global'];

interface HookInput {
  cwd: string;
  sessionId: string;
  payload: Record<string, unknown>[];
}

interface CapturedRequest {
  url: string;
  contentType: string;
  body: string;
}

type WireEvent = Record<string, unknown>;

/** The shared hook flow with the real reduction decision; only the agent-specific parts are minimal. */
class TestHookAdapter extends OtlpAgentAdapter<HookInput> {
  readonly name = HOOK_AGENT_NAME;
  private sequence = 0;

  protected parseHookInput(raw: string): HookInput | null {
    return JSON.parse(raw) as HookInput;
  }
  protected extractHookContext(input: HookInput): OtlpHookContext {
    const prompt = input.payload[0]?.['prompt'];
    return { cwd: input.cwd, sessionId: input.sessionId, ...(typeof prompt === 'string' ? { prompt } : {}) };
  }
  protected async isTracked(): Promise<boolean> {
    return true;
  }
  protected async evaluate(input: HookInput): Promise<ForwardDecision> {
    return { decision: 'forward', payload: input.payload };
  }
  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return { platform: 'test-platform' };
  }
  protected resolveEventType(event: Record<string, unknown>): string {
    return event['hook_event_name'] === 'UserPromptSubmit' ? 'agent.prompt.submit' : 'agent.tool.start';
  }
  protected buildEventId(event: Record<string, unknown>): string {
    this.sequence += 1;
    return `test-event:${String(event['session_id'])}:${this.sequence}`;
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

/** A real repository on `branch` whose origin is `org/repo`: branch and remote detection run for real. */
function createRepo(prefix: string, branch: string): TempWorkspace {
  const repo = createTempWorkspace(prefix);
  git(repo.path, 'init', '-q');
  git(repo.path, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git(repo.path, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
  return repo;
}

function ndjson(body: string): WireEvent[] {
  return body
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WireEvent);
}

function expectNoSecretWords(text: string, label: string): void {
  for (const word of SECRET_WORDS) {
    expect(text.toLowerCase(), `${label} still carries "${word}"`).not.toContain(word);
  }
}

function attributeText(attributes: unknown, key: string): string | undefined {
  const list = attributes as { key: string; value: { stringValue?: string } }[];
  return list.find((attribute) => attribute.key === key)?.value.stringValue;
}

function attributeValue(attributes: unknown, key: string): Record<string, unknown> | undefined {
  const list = attributes as { key: string; value: Record<string, unknown> }[];
  return list.find((attribute) => attribute.key === key)?.value;
}

describe('analytics prompt reduction: what leaves the machine', () => {
  setupTestIsolation();

  const backendRequests: CapturedRequest[] = [];
  const daemonHookBodies: string[] = [];
  const hookSpools = new Map<Scenario, string>();
  const workspaces: TempWorkspace[] = [];
  const saved = {
    project: process.env.CODEMIE_PROJECT,
    pinned: process.env.CLAUDE_PROJECT_DIR,
    story: process.env.SDLC_ANALYTICS_STORY_ID,
  };
  const warnSpy = vi.spyOn(logger, 'warn');
  let protobufPost: { status: number; warnedWith: string[]; spooledForReduced: boolean; spooledForControl: boolean };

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

  async function postOtlp(signal: 'logs' | 'metrics' | 'traces', contentType: string, body: string): Promise<number> {
    const response = await fetch(`${PROXY_URL}/v1/analytics/otlp/v1/${signal}`, {
      method: 'POST',
      headers: { 'content-type': contentType, authorization: `Bearer ${GATEWAY_KEY}` },
      body,
    });
    return response.status;
  }

  /** Two prompts and a tool event of one session, as three hook invocations from `cwd`. */
  async function runSession(sessionId: string, cwd: string, extraToolCwd?: string): Promise<void> {
    const adapter = new TestHookAdapter();
    const run = async (folder: string, payload: WireEvent[]): Promise<void> => {
      await adapter.processOtlpEvent(JSON.stringify({ cwd: folder, sessionId, payload }), {
        policy: backendPolicy,
        ensureOtlpProxy: async () => {},
        forwardOtlpEventsToSpool,
      });
    };
    await run(cwd, [
      { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: PROMPT_ONE, command_name: 'sdlc-factory:sdlc-standard', title: TITLE },
    ]);
    await run(cwd, [
      { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: PROMPT_TWO, command_name: '', title: TITLE },
    ]);
    const tool = (id: string): WireEvent => ({
      session_id: sessionId,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: id,
      tool_input: { command: TOOL_COMMAND },
      tool_response: TOOL_RESPONSE,
      description: DESCRIPTION,
      title: TITLE,
      file_path: FILE_PATH,
      error: ERROR_TEXT,
    });
    await run(cwd, [tool('toolu_1')]);
    if (extraToolCwd) {
      await run(extraToolCwd, [tool('toolu_2')]);
    }
  }

  function otlpJson(signal: 'logs' | 'metrics' | 'traces', sessionId: string): string {
    const str = (key: string, value: string): unknown => ({ key, value: { stringValue: value } });
    const attributes = [
      str('event.name', 'claude_code.user_prompt'),
      str('tool_name', 'Skill'),
      str('prompt', 'fix the acme payroll bug'),
      str('user_email', 'dev@acme.example'),
      str('tool_parameters', JSON.stringify({ skill_name: 'sdlc-factory:sdlc-standard', file_path: FILE_PATH })),
      { key: 'input_tokens', value: { intValue: '120' } },
      { key: 'success', value: { boolValue: true } },
    ];
    const resource = { attributes: [str('session.id', sessionId), str('service.name', 'claude-code')] };
    if (signal === 'logs') {
      const record = { timeUnixNano: '1767225600000000000', severityText: 'INFO', body: { stringValue: 'user prompt: fix the acme payroll bug' }, attributes };
      return JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [record] }] }] });
    }
    if (signal === 'metrics') {
      const dataPoint = { asInt: '7', attributes };
      const metric = { name: 'claude_code.token.usage', description: 'tokens spent on the acme payroll bug', unit: 'tokens', sum: { dataPoints: [dataPoint] } };
      return JSON.stringify({ resourceMetrics: [{ resource, scopeMetrics: [{ metrics: [metric] }] }] });
    }
    const span = { traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef', name: 'claude_code.tool', attributes };
    return JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] });
  }

  beforeAll(async () => {
    process.env.CODEMIE_PROJECT = PROJECT;
    delete process.env.CLAUDE_PROJECT_DIR;
    delete process.env.SDLC_ANALYTICS_STORY_ID;

    mocks.readState.mockResolvedValue({ url: PROXY_URL, targetUrl: BACKEND_URL, gatewayKey: GATEWAY_KEY });
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? '');
      if (url.startsWith(PROXY_URL)) {
        if (url.endsWith(DAEMON_HOOKS_PATH)) {
          daemonHookBodies.push(body);
        }
        return ingestLocally(url.slice(PROXY_URL.length), headers, body);
      }
      backendRequests.push({ url, contentType: headers.get('content-type') ?? '', body });
      return new Response(null, { status: 200 });
    });

    const flagged = createRepo('codemie-reduction-flagged-', PLAIN_BRANCH);
    const unflagged = createRepo('codemie-reduction-unflagged-', PLAIN_BRANCH);
    const plain = createRepo('codemie-reduction-plain-', PLAIN_BRANCH);
    const globalOn = createRepo('codemie-reduction-global-', TICKET_BRANCH);
    workspaces.push(flagged, unflagged, plain, globalOn);
    mkdirSync(join(flagged.path, '.codemie'));
    writeFileSync(join(flagged.path, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, analytics: { promptReduction: true } }));

    // 1. Hooks, in the order that keeps each decision independent: nothing is on anywhere, then one project, then an
    //    unflagged project while the first is flagged, then the global setting.
    await runSession(SESSIONS.off, plain.path);
    // The protobuf control: its hooks bind the decision to off. With none bound, its export would be held, not spooled.
    await runSession(SESSIONS.proto, plain.path);
    await runSession(SESSIONS.project, flagged.path, unflagged.path);
    await runSession(SESSIONS.other, unflagged.path);
    const globalConfig = join(getTestHome(), 'codemie-cli.config.json');
    writeFileSync(globalConfig, JSON.stringify({ version: 2, activeProfile: 'default', profiles: {}, analytics: { promptReduction: true } }));
    await runSession(SESSIONS.global, globalOn.path);
    rmSync(globalConfig, { force: true });

    // 2. Native OTLP/JSON for the reduced and the unreduced session, through the real ingest.
    for (const sessionId of [SESSIONS.project, SESSIONS.off]) {
      for (const signal of ['logs', 'metrics', 'traces'] as const) {
        expect(await postOtlp(signal, 'application/json', otlpJson(signal, sessionId))).toBe(200);
      }
    }

    // 3. Protobuf from an older connection: the reduced session's is dropped at ingest, an unreduced session's is spooled.
    resetProtobufDropLog();
    warnSpy.mockClear();
    const protobuf = (sessionId: string): string => `\u000a\u0024${sessionId}PROTOBUF-BODY-MARKER-acme-payroll`;
    const status = await postOtlp('logs', 'application/x-protobuf', protobuf(SESSIONS.project));
    const warnedWith = warnSpy.mock.calls.map((call) => String(call[0]));
    expect(await postOtlp('logs', 'application/x-protobuf', protobuf(SESSIONS.proto))).toBe(200);
    const spooled = async (sessionId: string): Promise<boolean> =>
      (await readFile(streamFile(sessionId, 'logs'), 'latin1').catch(() => '')).includes('PROTOBUF-BODY-MARKER');
    protobufPost = { status, warnedWith, spooledForReduced: await spooled(SESSIONS.project), spooledForControl: await spooled(SESSIONS.proto) };

    // 4. What the hooks wrote to disk, before delivery may touch it.
    for (const scenario of SCENARIOS) {
      hookSpools.set(scenario, await readFile(streamFile(SESSIONS[scenario], 'hooks'), 'utf-8'));
    }

    // 5. Real forwarder drains each session's spool to the (recorded) backend.
    const auth = toSSOAuth({ type: 'cookie', record: { cookies: { codemie_access_token: 'fake-token' }, apiUrl: BACKEND_URL } }, BACKEND_URL);
    for (const scenario of SCENARIOS) {
      await forwardSession(SESSIONS[scenario], false, auth);
    }
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    warnSpy.mockRestore();
    for (const workspace of workspaces) workspace.cleanup();
    for (const [key, value] of [['CODEMIE_PROJECT', saved.project], ['CLAUDE_PROJECT_DIR', saved.pinned], ['SDLC_ANALYTICS_STORY_ID', saved.story]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const forwardedHooks = (scenario: Scenario): WireEvent[] =>
    backendRequests
      .filter((request) => request.url.endsWith('/event-hooks'))
      .flatMap((request) => ndjson(request.body))
      .filter((event) => event['session_id'] === SESSIONS[scenario]);

  const nativeRecords = (sessionId: string, signal: 'logs' | 'metrics' | 'traces'): Record<string, unknown>[] =>
    backendRequests
      .filter((request) => request.url.endsWith(`/cli-analytics/${signal}`) && request.body.includes(sessionId))
      .map((request) => JSON.parse(request.body) as Record<string, unknown>);

  const byHookEvent = (events: WireEvent[], name: string): WireEvent[] => events.filter((event) => event['hook_event_name'] === name);

  /** The fields every reduced hook event shares, whatever it reports. */
  function expectReducedEnvelope(event: WireEvent, scenario: Scenario): void {
    expect(event['analytics_reduction'], 'the reduction stamp').toBe(true);
    expect(event['session_id']).toBe(SESSIONS[scenario]);
    expect(event['platform']).toBe('test-platform');
    expect(event['repo_remote']).toBe('org/repo');
    expect(event['schema_version']).toBe(2);
  }

  // @case analytics-prompt-reduction-for-restricted_TC_001
  describe.each([
    { scenario: 'project' as const, label: 'the project flag is on', branch: 'REDACTED:BRANCH', stories: ['TRK-123', 'TRK-456', '', ''] },
    { scenario: 'global' as const, label: 'the global flag is on', branch: 'TRK-123', stories: ['TRK-123', 'TRK-123', 'TRK-123'] },
  ])('hook events when $label', ({ scenario, branch, stories }) => {
    const eventCount = stories.length;
    it('replaces both prompts with their reduced form and keeps the command and ticket and merge request refs', () => {
      const events = forwardedHooks(scenario);
      expect(events).toHaveLength(eventCount);
      const [one, two] = byHookEvent(events, 'UserPromptSubmit');
      expect(one['prompt_body']).toMatch(COMMAND_PHRASES);
      expect(one['command_name']).toBe('sdlc-factory:sdlc-standard');
      expect(two['prompt_body']).toBe('TRK-456 !78 · Chatted with the agent');
      for (const prompt of [one, two]) {
        expectReducedEnvelope(prompt, scenario);
        expect(prompt['prompt'], 'the raw prompt field').toBe('REDACTED:PROMPT');
        expect(prompt['title']).toBe('REDACTED:TITLE');
      }
    });

    it('redacts the tool fields and the free text, and keeps names, ids and the repository', () => {
      const [tool] = byHookEvent(forwardedHooks(scenario), 'PreToolUse');
      expectReducedEnvelope(tool, scenario);
      expect(tool['tool_name']).toBe('Bash');
      expect(tool['tool_use_id']).toBe('toolu_1');
      expect(tool['tool_input']).toBe('REDACTED:TOOL-INPUT');
      expect(tool['tool_response']).toBe('REDACTED:TOOL-RESPONSE');
      expect(tool['description']).toBe('REDACTED:DESCRIPTION');
      expect(tool['title']).toBe('REDACTED:TITLE');
      expect(tool['file_path']).toBe('REDACTED:FILE-PATH');
      expect(tool['error']).toBe('REDACTED:ERROR');
      expect(tool['cwd'], 'the repository name').toBe(extractRepository(workspaces[scenario === 'project' ? 0 : 3].path));
    });

    it('cuts the branch and keeps the story of every event', () => {
      const events = forwardedHooks(scenario);
      for (const event of events) {
        expect(event['git_branch']).toBe(branch);
      }
      expect(events.map((event) => event['story_id'])).toEqual(stories);
    });

    it('never lets the free text out, at the hop to the daemon, on disk or at the backend', () => {
      const hops = daemonHookBodies.filter((body) => body.includes(SESSIONS[scenario]));
      expect(hops).toHaveLength(eventCount);
      for (const hop of hops) {
        expectNoSecretWords(hop, 'the hop to the daemon');
        expect(hop).toContain('"analytics_reduction":true');
      }
      expectNoSecretWords(hookSpools.get(scenario) ?? '', 'the hook spool on disk');
      expect(hookSpools.get(scenario)).toContain('REDACTED:TOOL-INPUT');
      const sent = backendRequests.filter((request) => request.url.endsWith('/event-hooks') && request.body.includes(SESSIONS[scenario]));
      expect(sent).toHaveLength(1);
      expectNoSecretWords(sent[0].body, 'the forwarded hook batch');
    });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_001
  it('reports the same story per event as the session of the same prompts with the setting off', () => {
    const reduced = forwardedHooks('project').slice(0, 3);
    const unreduced = forwardedHooks('off');
    expect(reduced.map((event) => event['story_id'])).toEqual(unreduced.map((event) => event['story_id']));
    expect(reduced.map((event) => event['story_source'])).toEqual(unreduced.map((event) => event['story_source']));
    expect(unreduced.map((event) => event['story_id'])).toEqual(['TRK-123', 'TRK-456', '']);
  });

  // @case analytics-prompt-reduction-for-restricted_TC_001
  it('keeps a session reduced when a later hook of it comes from a folder with no flag of its own', () => {
    const [firstTool, laterTool] = byHookEvent(forwardedHooks('project'), 'PreToolUse');
    expect(firstTool['tool_use_id']).toBe('toolu_1');
    expect(laterTool['tool_use_id']).toBe('toolu_2');
    expectReducedEnvelope(laterTool, 'project');
    expect(laterTool['tool_input']).toBe('REDACTED:TOOL-INPUT');
    expect(laterTool['git_branch']).toBe('REDACTED:BRANCH');
  });

  // @case analytics-prompt-reduction-for-restricted_TC_001
  describe.each([
    { scenario: 'off' as const, label: 'the setting is off everywhere' },
    { scenario: 'other' as const, label: 'only another project has the flag' },
  ])('hook events when $label', ({ scenario }) => {
    it('sends the prompts, tool fields, titles and branch exactly as without the feature', () => {
      const events = forwardedHooks(scenario);
      expect(events).toHaveLength(3);
      const [one, two] = byHookEvent(events, 'UserPromptSubmit');
      const [tool] = byHookEvent(events, 'PreToolUse');
      expect(one['prompt_body']).toBe(PROMPT_ONE);
      expect(one['prompt']).toBe(PROMPT_ONE);
      expect(two['prompt_body']).toBe(PROMPT_TWO);
      expect(two['prompt']).toBe(PROMPT_TWO);
      expect(JSON.parse(String(tool['tool_input']))).toEqual({ command: TOOL_COMMAND });
      expect(tool['tool_response']).toBe(TOOL_RESPONSE);
      expect(tool['description']).toBe(DESCRIPTION);
      expect(tool['file_path']).toBe(FILE_PATH);
      expect(tool['error']).toBe(ERROR_TEXT);
      for (const event of events) {
        expect(event['title']).toBe(TITLE);
        expect(event['git_branch']).toBe(PLAIN_BRANCH);
        expect(event).not.toHaveProperty('analytics_reduction');
      }
      expect(events.map((event) => event['story_id'])).toEqual(['TRK-123', 'TRK-456', '']);
    });

    it('carries no redaction placeholder anywhere on the way out', () => {
      const sent = backendRequests.filter((request) => request.url.endsWith('/event-hooks') && request.body.includes(SESSIONS[scenario]));
      expect(sent).toHaveLength(1);
      expect(sent[0].body).not.toContain('REDACTED:');
      expect(hookSpools.get(scenario)).not.toContain('REDACTED:');
    });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_003
  describe('native Claude Code OTLP/JSON of a reduced session', () => {
    const sessionId = SESSIONS.project;

    it('replaces the log body and every attribute off the keep-list, keeps the names and the numbers', () => {
      const [record] = nativeRecords(sessionId, 'logs') as unknown as {
        resourceLogs: { resource: { attributes: unknown[] }; scopeLogs: { logRecords: Record<string, unknown>[] }[] }[];
      }[];
      expect(nativeRecords(sessionId, 'logs')).toHaveLength(1);
      const logRecord = record.resourceLogs[0].scopeLogs[0].logRecords[0];
      const attributes = logRecord['attributes'];
      expect(logRecord['body']).toEqual({ stringValue: 'REDACTED:BODY' });
      expect(logRecord['severityText']).toBe('REDACTED:SEVERITY-TEXT');
      expect(logRecord['timeUnixNano']).toBe('1767225600000000000');
      expect(attributeText(record.resourceLogs[0].resource.attributes, 'session.id')).toBe(sessionId);
      expect(attributeText(attributes, 'event.name')).toBe('claude_code.user_prompt');
      expect(attributeText(attributes, 'tool_name')).toBe('Skill');
      expect(attributeText(attributes, 'prompt')).toBe('REDACTED:PROMPT');
      expect(attributeText(attributes, 'user_email')).toBe('REDACTED:USER-EMAIL');
      expect(attributeValue(attributes, 'input_tokens')).toEqual({ intValue: '120' });
      expect(attributeValue(attributes, 'success')).toEqual({ boolValue: true });
    });

    it('keeps only the skill name of the tool parameters', () => {
      const [record] = nativeRecords(sessionId, 'logs') as unknown as {
        resourceLogs: { scopeLogs: { logRecords: { attributes: unknown }[] }[] }[];
      }[];
      const parameters = attributeText(record.resourceLogs[0].scopeLogs[0].logRecords[0].attributes, 'tool_parameters');
      expect(JSON.parse(String(parameters))).toEqual({ skill_name: 'sdlc-factory:sdlc-standard', file_path: 'REDACTED:FILE-PATH' });
    });

    it('reduces the metric and trace records the same way and leaks no free text in any signal', () => {
      const [metrics] = nativeRecords(sessionId, 'metrics') as unknown as {
        resourceMetrics: { scopeMetrics: { metrics: { name: string; description: string; unit: string; sum: { dataPoints: { asInt: string; attributes: unknown }[] } }[] }[] }[];
      }[];
      const metric = metrics.resourceMetrics[0].scopeMetrics[0].metrics[0];
      expect(metric.name).toBe('claude_code.token.usage');
      expect(metric.description).toBe('REDACTED:DESCRIPTION');
      expect(metric.unit).toBe('tokens');
      expect(metric.sum.dataPoints[0].asInt).toBe('7');
      expect(attributeText(metric.sum.dataPoints[0].attributes, 'prompt')).toBe('REDACTED:PROMPT');

      const [traces] = nativeRecords(sessionId, 'traces') as unknown as {
        resourceSpans: { scopeSpans: { spans: { name: string; attributes: unknown }[] }[] }[];
      }[];
      const span = traces.resourceSpans[0].scopeSpans[0].spans[0];
      expect(span.name).toBe('claude_code.tool');
      expect(attributeText(span.attributes, 'tool_name')).toBe('Skill');
      expect(attributeText(span.attributes, 'prompt')).toBe('REDACTED:PROMPT');

      for (const signal of ['logs', 'metrics', 'traces'] as const) {
        const sent = backendRequests.filter((request) => request.url.endsWith(`/cli-analytics/${signal}`) && request.body.includes(sessionId));
        expect(sent, signal).toHaveLength(1);
        expect(sent[0].contentType).toBe('application/json');
        expectNoSecretWords(sent[0].body, `the ${signal} record`);
        expect(sent[0].body).not.toContain('dev@');
      }
    });

    it('leaves the same export of an unreduced session as it was, apart from masking', () => {
      const [record] = nativeRecords(SESSIONS.off, 'logs') as unknown as {
        resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[];
      }[];
      const logRecord = record.resourceLogs[0].scopeLogs[0].logRecords[0];
      expect(logRecord['body']).toEqual({ stringValue: 'user prompt: fix the acme payroll bug' });
      expect(logRecord['severityText']).toBe('INFO');
      expect(attributeText(logRecord['attributes'], 'prompt')).toBe('fix the acme payroll bug');
      expect(backendRequests.filter((request) => request.body.includes(SESSIONS.off) && request.body.includes('REDACTED:'))).toEqual([]);
    });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_004
  describe('protobuf OTLP from an older Claude Code connection', () => {
    it('is answered 200 and dropped for a reduced session: nothing spooled, nothing forwarded', () => {
      expect(protobufPost.status).toBe(200);
      expect(protobufPost.spooledForReduced, 'protobuf bytes on the spool of the reduced session').toBe(false);
      const protobufRequests = backendRequests.filter((request) => request.contentType.includes('protobuf'));
      expect(protobufRequests).toEqual([]);
      expect(backendRequests.filter((request) => request.body.includes('PROTOBUF-BODY-MARKER'))).toEqual([]);
    });

    it('names the reconnect command in the warning', () => {
      const warnings = protobufPost.warnedWith.filter((message) => message.includes('protobuf OTLP dropped'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('codemie proxy connect --claude-otlp');
      expect(warnings[0]).toContain('prompt reduction');
    });

    it('still delivers the JSON records and the hook records of the same session', () => {
      expect(nativeRecords(SESSIONS.project, 'logs')).toHaveLength(1);
      expect(nativeRecords(SESSIONS.project, 'metrics')).toHaveLength(1);
      expect(nativeRecords(SESSIONS.project, 'traces')).toHaveLength(1);
      expect(forwardedHooks('project')).toHaveLength(4);
    });

    it('spools the same protobuf for a session that is not reduced', () => {
      expect(protobufPost.spooledForControl, 'protobuf bytes on the spool of the unreduced session').toBe(true);
    });
  });
});
