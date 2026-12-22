/**
 * The hook adapters under `LocalPolicy`, posting through the real sender to the daemon state's intake (a stand-in HTTP
 * server): no project, no pin, no evidence record, no owner-pending entry; the lead's `--include-external` and the
 * exclusion mark decide what is gathered.
 * @group unit
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const isolated = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-policy-adapters-')));
  const names = ['HOME', 'USERPROFILE', 'CODEMIE_HOME', 'COPILOT_HOME', 'CODEMIE_SESSION_ID', 'CODEMIE_PROJECT', 'CLAUDE_PROJECT_DIR'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env['HOME'] = dir;
  process.env['USERPROFILE'] = dir;
  process.env['CODEMIE_HOME'] = path.join(dir, '.codemie');
  process.env['COPILOT_HOME'] = path.join(dir, '.copilot');
  delete process.env['CODEMIE_SESSION_ID'];
  delete process.env['CLAUDE_PROJECT_DIR'];
  return { dir, saved };
});

// The sign-in check reaches the network: the local policy never runs it, so any call fails the hook loudly.
vi.mock('@/providers/plugins/sso/sso.auth-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/sso.auth-gate.js')>()),
  ensureCodeMieSsoAuth: vi.fn(async () => {
    throw new Error('sign-in check ran');
  }),
  ensureCodeMieSsoAuthOrWait: vi.fn(async () => {
    throw new Error('sign-in check ran');
  }),
}));
// Runs `claude --version`: no client binary is run by a test.
vi.mock('@/agents/plugins/claude-code-otlp/client-version-cache.js', () => ({
  resolveClientVersion: vi.fn(async () => '2.1.0'),
}));

const { OtlpAgentAdapter } = await import('@/agents/core/OtlpAgentAdapter.js');
const { ClaudeCodeOtlpPlugin } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.js');
const { CopilotCliOtlpPlugin } = await import('@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.js');
const { CopilotChatOtlpPlugin } = await import('@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.plugin.js');
const { forwardOtlpEventsToSpool } = await import('@/agents/plugins/utils.js');
const { LocalPolicy } = await import('../local-policy.js');
type Decision = import('@/agents/core/OtlpAgentAdapter.js').ForwardDecision;
type Context = import('@/agents/core/OtlpAgentAdapter.js').OtlpHookContext;

const codemieHome = join(isolated.dir, '.codemie');
const tracked = join(isolated.dir, 'work', 'tracked');
const excluded = join(isolated.dir, 'work', 'excluded');

/** Every hooks batch the stand-in intake received. */
const received: Array<{ agentName: string; hookEvents: Array<Record<string, unknown>> }> = [];
let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf-8')));
    req.on('end', () => {
      if (req.url === '/v1/analytics/hooks') received.push(JSON.parse(body));
      res.statusCode = 202;
      res.end('{"accepted":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await (await import('@/utils/logger.js')).logger.close();
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolated.dir, { recursive: true, force: true });
});

function writeSettings(includeExternal: string): void {
  writeFileSync(
    join(codemieHome, 'analytics-sync.json'),
    JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal })
  );
}

/** The developer's filters: `excluded` left out for each client, both Copilot connectors on for the user. */
function writeFilters(): void {
  writeFileSync(join(codemieHome, 'claude-analytics.json'), JSON.stringify({ excludedProjects: [excluded] }));
  writeFileSync(
    join(codemieHome, 'copilot-analytics.json'),
    JSON.stringify({
      version: 1,
      connectors: { 'copilot-cli-otlp': { excludedProjects: [excluded] }, 'copilot-chat-otlp': { excludedProjects: [excluded] } },
    })
  );
  writeFileSync(
    join(codemieHome, 'copilot-connectors.json'),
    JSON.stringify({
      version: 1,
      connectors: { 'copilot-cli-otlp': { enabled: true, scope: 'user' }, 'copilot-chat-otlp': { enabled: true, scope: 'user' } },
    })
  );
}

beforeEach(() => {
  rmSync(codemieHome, { recursive: true, force: true });
  mkdirSync(codemieHome, { recursive: true });
  mkdirSync(join(tracked, '.codemie'), { recursive: true });
  mkdirSync(excluded, { recursive: true });
  // The working folder names a project and the shell exports another: neither reaches an event of the local folder.
  writeFileSync(join(tracked, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ codeMieProject: 'folder-project' }));
  vi.stubEnv('CODEMIE_PROJECT', 'env-project');
  writeFilters();
  writeSettings('always');
  writeFileSync(
    join(codemieHome, 'proxy-daemon.json'),
    JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}`, profile: '', gatewayKey: 'codemie-proxy', mode: 'local', startedAt: 'x' })
  );
  received.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const deps = () => ({
  policy: new LocalPolicy(),
  ensureOtlpProxy: async () => undefined,
  resolveDestination: async () => null,
  forwardOtlpEventsToSpool,
});

const receivedSessions = (): string[] => received.flatMap((batch) => batch.hookEvents.map((event) => String(event['session_id'])));

interface FakeInput {
  cwd: string;
  sessionId: string;
}

/** An adapter whose events go through the base flow: the common fields, the stamp step, the sender. */
class FakeAdapter extends OtlpAgentAdapter<FakeInput> {
  readonly name = 'claude-code-otlp';

  protected parseHookInput(raw: string): FakeInput | null {
    return JSON.parse(raw) as FakeInput;
  }
  protected async extractHookContext(input: FakeInput): Promise<Context> {
    const evidenceInputs = await this.policy.evidenceInputs(async () => ({
      routing: { routed: false, routing_proof: 'proven' as const },
      funding_route: 'subscription' as const,
      collection_generation: 0,
    }));
    return { cwd: input.cwd, sessionId: input.sessionId, ...(evidenceInputs && { evidenceInputs }) };
  }
  protected async isTracked(): Promise<boolean> {
    return true;
  }
  protected override sessionIdOf(input: FakeInput): string {
    return input.sessionId;
  }
  protected async evaluate(input: FakeInput): Promise<Decision> {
    return { decision: 'forward', payload: [{ type: 'fake.event', session_id: input.sessionId }] };
  }
  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return {};
  }
  protected resolveEventType(event: Record<string, unknown>): string {
    return String(event['type']);
  }
  protected buildEventId(event: Record<string, unknown>): string {
    return `fake:${String(event['session_id'])}`;
  }
}

describe('the base adapter with LocalPolicy', () => {
  it('posts to the state intake with an empty project, no pin, no evidence record, no owner-pending entry', async () => {
    await new FakeAdapter().processOtlpEvent(JSON.stringify({ cwd: tracked, sessionId: 'base-1' }), deps());

    expect(receivedSessions()).toEqual(['base-1']);
    expect(received[0].hookEvents.map((event) => event['codemie_project_name'])).toEqual(['']);
    expect(existsSync(join(codemieHome, 'otlp-session-project'))).toBe(false);
    expect(existsSync(join(codemieHome, 'analytics', 'state', 'evidence'))).toBe(false);
    expect(existsSync(join(codemieHome, 'evidence'))).toBe(false);
    expect(existsSync(join(codemieHome, 'analytics', 'state', 'owner-pending'))).toBe(false);
  });

  it.each([
    ['never', 'never'],
    ...(process.platform === 'win32' ? [] : [['windows off Windows', 'windows']]),
  ])('the lead\'s %s → nothing posted, nothing printed', async (_case, value) => {
    writeSettings(value);
    const log = vi.spyOn(console, 'log');

    await new FakeAdapter().processOtlpEvent(JSON.stringify({ cwd: tracked, sessionId: 'base-2' }), deps());

    expect(received).toEqual([]);
    expect(log.mock.calls).toEqual([]);
    log.mockRestore();
  });
});

describe('a session that fired a hook in an excluded folder', () => {
  const cases = [
    {
      client: 'Claude Code',
      make: () => new ClaudeCodeOtlpPlugin(),
      hook: (sessionId: string, cwd: string) =>
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, transcript_path: '', cwd, prompt: 'hi' }),
    },
    {
      client: 'Copilot CLI',
      make: () => new CopilotCliOtlpPlugin(),
      hook: (sessionId: string, cwd: string) =>
        JSON.stringify({ sessionId, cwd, timestamp: 1_764_000_000_000, codemieEventName: 'userPromptTransformed', prompt: 'hi' }),
    },
    {
      client: 'Copilot Chat',
      make: () => new CopilotChatOtlpPlugin(),
      hook: (sessionId: string, cwd: string) =>
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', timestamp: '2026-11-25T10:00:00.000Z', session_id: sessionId, cwd, prompt: 'hi' }),
    },
  ];

  it.each(cases)('$client: nothing is posted back in a tracked folder; another session is', async ({ make, hook }) => {
    const adapter = make();

    await adapter.processOtlpEvent(hook('ex-1', excluded), deps());
    expect(existsSync(join(codemieHome, 'analytics', 'excluded', 'ex-1'))).toBe(true);

    await adapter.processOtlpEvent(hook('ex-1', tracked), deps());
    expect(received).toEqual([]);

    await adapter.processOtlpEvent(hook('ex-2', tracked), deps());
    expect(receivedSessions()).toContain('ex-2');
    expect(receivedSessions()).not.toContain('ex-1');
  });

  it('Copilot Chat: gathered only when the lead\'s rule admits it', async () => {
    const hook = cases[2].hook;
    writeSettings('never');
    await new CopilotChatOtlpPlugin().processOtlpEvent(hook('chat-1', tracked), deps());
    expect(received).toEqual([]);

    writeSettings('always');
    await new CopilotChatOtlpPlugin().processOtlpEvent(hook('chat-1', tracked), deps());
    expect(receivedSessions()).toContain('chat-1');
  });
});

describe('Copilot with no local daemon', () => {
  it.each([
    {
      client: 'Copilot CLI userPromptTransformed',
      make: () => new CopilotCliOtlpPlugin(),
      hook: JSON.stringify({ sessionId: 'down-1', cwd: tracked, timestamp: 1_764_000_000_000, codemieEventName: 'userPromptTransformed', prompt: 'hi' }),
    },
    {
      client: 'Copilot Chat UserPromptSubmit',
      make: () => new CopilotChatOtlpPlugin(),
      hook: JSON.stringify({ hook_event_name: 'UserPromptSubmit', timestamp: '2026-11-25T10:00:00.000Z', session_id: 'down-1', cwd: tracked, prompt: 'hi' }),
    },
  ])('$client: the event is dropped, no block output', async ({ make, hook }) => {
    rmSync(join(codemieHome, 'proxy-daemon.json'));
    const log = vi.spyOn(console, 'log');

    await make().processOtlpEvent(hook, deps());

    expect(log.mock.calls).toEqual([]);
    expect(received).toEqual([]);
    log.mockRestore();
  });
});
