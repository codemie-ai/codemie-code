/**
 * The hook command delegates analytics agents to processOtlpEvent and hands it
 * the ensureOtlpProxy callback.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';

vi.mock('../proxy/otlp-cold-start.js', () => ({ ensureOtlpProxy: vi.fn() }));
vi.mock('../proxy/local-daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../proxy/local-daemon.js')>()),
  ensureLocalOtlpProxy: vi.fn(),
}));

const readAnalyticsCookieAuth = vi.hoisted(() => vi.fn());
const metricsSenderOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const sendSessionStart = vi.hoisted(() => vi.fn());
const sendSessionEnd = vi.hoisted(() => vi.fn());

vi.mock('@/providers/plugins/sso/session/cookie-auth.js', () => ({ readAnalyticsCookieAuth }));
vi.mock('@/providers/plugins/sso/index.js', () => ({
  MetricsSender: vi.fn(function (this: Record<string, unknown>, options: Record<string, unknown>) {
    metricsSenderOptions.push(options);
    this.sendSessionStart = sendSessionStart;
    this.sendSessionEnd = sendSessionEnd;
  }),
}));

import { writeFileSync, rmSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHookCommand, processEvent } from '../hook.js';
import type { HookProcessingConfig } from '../hook.js';
import { getSessionPath } from '@/agents/core/session/session-config.js';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import type { BaseHookEvent } from '@/agents/core/types.js';
import { ensureOtlpProxy } from '../proxy/otlp-cold-start.js';
import { ensureLocalOtlpProxy } from '../proxy/local-daemon.js';
import { LocalPolicy } from '../shared/analytics-collection/local-policy.js';
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { AgentRegistry } from '../../../agents/registry.js';
import { OtlpAgentAdapter } from '@/agents/core/OtlpAgentAdapter.js';
import type { ForwardDecision, OtlpHookContext } from '@/agents/core/OtlpAgentAdapter.js';

class TrackedNoopAdapter extends OtlpAgentAdapter<{ cwd: string }> {
  readonly name = 'fake-tracked';
  protected parseHookInput(raw: string) {
    return JSON.parse(raw) as { cwd: string };
  }
  protected extractHookContext(input: { cwd: string }): OtlpHookContext {
    return { cwd: input.cwd };
  }
  protected async isTracked(): Promise<boolean> {
    return true;
  }
  protected async evaluate(): Promise<ForwardDecision> {
    return { decision: 'forward', payload: [] };
  }
  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return {};
  }
  protected resolveEventType(): string {
    return 'fake.event';
  }
}

describe('hook command analytics wiring', () => {
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/w/a' })]),
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it('calls processOtlpEvent with the parsed input and { ensureOtlpProxy, policy, destination, forwardOtlpEventsToSpool }', async () => {
    const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

    await createHookCommand().parseAsync(['--agent', 'claude-code-otlp'], { from: 'user' });

    expect(AgentRegistry.getAnalyticsAgent).toHaveBeenCalledWith('claude-code-otlp');
    expect(processOtlpEvent).toHaveBeenCalledTimes(1);
    const [input, deps] = processOtlpEvent.mock.calls[0];
    expect(JSON.parse(input as string)).toMatchObject({ hook_event_name: 'UserPromptSubmit' });
    const { resolveDestination, ...rest } = deps as { resolveDestination?: () => Promise<{ source: string } | null>; destination?: unknown };
    expect(rest).toEqual({ ensureOtlpProxy, policy: expect.any(BackendPolicy), forwardOtlpEventsToSpool });
    // The background destination is not resolved here: the adapter resolves it only after its tracked gate (CR-017).
    expect(rest).not.toHaveProperty('destination');
    expect(typeof resolveDestination).toBe('function');
    expect((deps as { ensureOtlpProxy: unknown }).ensureOtlpProxy).toBe(ensureOtlpProxy);
  });

  it('the background destination is resolved once after the tracked gate, and never for an untracked project (CR-017)', async () => {
    class UntrackedAdapter extends TrackedNoopAdapter {
      protected override async isTracked(): Promise<boolean> {
        return false;
      }
    }
    const raw = JSON.stringify({ cwd: '/w/a' });
    const depsOf = (resolveDestination: () => Promise<null>) =>
      ({ ensureOtlpProxy: vi.fn(), policy: new BackendPolicy(), resolveDestination, forwardOtlpEventsToSpool: vi.fn() }) as never;

    const untracked = vi.fn(async () => null);
    await new UntrackedAdapter().processOtlpEvent(raw, depsOf(untracked));
    expect(untracked).not.toHaveBeenCalled();

    const tracked = vi.fn(async () => null);
    await new TrackedNoopAdapter().processOtlpEvent(raw, depsOf(tracked));
    expect(tracked).toHaveBeenCalledTimes(1);
  });

  it('hands a session-proxy launch its own destination and the policy that always tracks it', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:47003');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_HOOKS', 'claude-code-otlp');
    vi.stubEnv('CODEMIE_PROJECT', 'launch-project');
    try {
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp', '--source', 'plugin'], { from: 'user' });

      const deps = processOtlpEvent.mock.calls[0][1] as { destination: unknown; policy: { alwaysTracked?: () => boolean } };
      expect(deps.destination).toMatchObject({ source: 'session-proxy', project: 'launch-project' });
      // The launch key is a credential: it stays out of the destination and of everything the adapter is handed (CR-020).
      expect(JSON.stringify(deps)).not.toContain('test-key');
      expect(deps.policy.alwaysTracked?.()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('without the launch marker the connector entry sends and the marked entry stands down: one sender either way (CR-016)', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:47003');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_HOOKS', '');
    try {
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      // The launch did not confirm its marked entry (hook file not written, plugin not loaded): the connector's sends.
      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp'], { from: 'user' });
      expect(processOtlpEvent).toHaveBeenCalledTimes(1);
      expect((processOtlpEvent.mock.calls[0][1] as { destination: { source: string } }).destination.source).toBe('session-proxy');

      Object.defineProperty(process, 'stdin', {
        value: Readable.from([JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/w/a' })]),
        configurable: true,
      });
      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp', '--source', 'plugin'], { from: 'user' });
      expect(processOtlpEvent).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('connector hook stands down when the session-proxy env is present', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:47003');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_HOOKS', 'claude-code-otlp');
    try {
      vi.mocked(ensureOtlpProxy).mockClear();
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      // The connector's user-settings entry carries no --source marker.
      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp'], { from: 'user' });

      expect(processOtlpEvent).not.toHaveBeenCalled();
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('connector hook stands down under the session-proxy env (copilot-cli-otlp)', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:47003');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_HOOKS', 'copilot-cli-otlp');
    try {
      vi.mocked(ensureOtlpProxy).mockClear();
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      // The connector's Copilot hook file entry carries no --source marker.
      await createHookCommand().parseAsync(['--agent', 'copilot-cli-otlp', '--event', 'userPromptSubmitted'], { from: 'user' });
      expect(processOtlpEvent).not.toHaveBeenCalled();
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);

      // The launcher's marked entry is the one that sends (fresh stdin: the first invocation consumed it).
      Object.defineProperty(process, 'stdin', {
        value: Readable.from([JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/w/a' })]),
        configurable: true,
      });
      await createHookCommand().parseAsync(
        ['--agent', 'copilot-cli-otlp', '--event', 'userPromptSubmitted', '--source', 'plugin'], { from: 'user' }
      );
      expect(processOtlpEvent).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the launcher\'s marked Copilot entry sends nothing and starts no daemon without the session-proxy env', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', '');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', '');
    try {
      vi.mocked(ensureOtlpProxy).mockClear();
      vi.mocked(ensureLocalOtlpProxy).mockClear();
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      await createHookCommand().parseAsync(
        ['--agent', 'copilot-cli-otlp', '--event', 'userPromptSubmitted', '--source', 'plugin'], { from: 'user' }
      );

      expect(processOtlpEvent).not.toHaveBeenCalled();
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
      expect(ensureLocalOtlpProxy).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('copilot-chat-otlp connector entries do not stand down under the session-proxy env', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:47003');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
    try {
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      await createHookCommand().parseAsync(['--agent', 'copilot-chat-otlp'], { from: 'user' });

      expect(processOtlpEvent).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shipped OTLP hook sends nothing and starts no daemon when the session-proxy env is absent', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', '');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', '');
    try {
      vi.mocked(ensureOtlpProxy).mockClear();
      vi.mocked(ensureLocalOtlpProxy).mockClear();
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp', '--source', 'plugin'], { from: 'user' });

      expect(processOtlpEvent).not.toHaveBeenCalled();
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
      expect(ensureLocalOtlpProxy).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the shipped Claude plugin carries a marked OTLP entry for every connector event, with the connector timeouts', async () => {
    const { readFileSync } = await import('node:fs');
    const { HOOK_EVENTS, CODEMIE_HOOK_TIMEOUT_SECONDS, CODEMIE_POST_COMPACT_HOOK_TIMEOUT_SECONDS, CODEMIE_USER_PROMPT_HOOK_TIMEOUT_SECONDS } =
      await import('../proxy/connectors/claude-code-otlp.js');
    const shipped = JSON.parse(
      readFileSync(join(process.cwd(), 'src/agents/plugins/claude/plugin/hooks/hooks.json'), 'utf-8')
    ) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number; async?: boolean }> }>> };

    for (const eventName of HOOK_EVENTS) {
      const entries = (shipped.hooks[eventName] ?? []).flatMap((group) => group.hooks)
        .filter((hook) => hook.command === 'codemie hook --agent claude-code-otlp --source plugin');
      expect(entries, eventName).toHaveLength(1);
      const expectedTimeout = eventName === 'PostCompact'
        ? CODEMIE_POST_COMPACT_HOOK_TIMEOUT_SECONDS
        : eventName === 'UserPromptSubmit' ? CODEMIE_USER_PROMPT_HOOK_TIMEOUT_SECONDS : CODEMIE_HOOK_TIMEOUT_SECONDS;
      expect(entries[0].timeout, eventName).toBe(expectedTimeout);
      expect(entries[0].async === true, eventName).toBe(eventName === 'PostCompact');
    }
  });

  it('in the local mode hands processOtlpEvent a LocalPolicy and the local launcher', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codemie-hook-wiring-local-'));
    vi.stubEnv('CODEMIE_HOME', home);
    try {
      writeFileSync(join(home, 'analytics-sync.json'), JSON.stringify({
        webhookUrl: 'https://example.invalid/hook?sig=FAKE',
        format: 'json',
        includeExternal: 'never',
        at: '03:00',
        local: true,
        localJob: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' },
      }));
      vi.mocked(ensureOtlpProxy).mockClear();
      const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);

      await createHookCommand().parseAsync(['--agent', 'claude-code-otlp'], { from: 'user' });

      const deps = processOtlpEvent.mock.calls[0][1] as { ensureOtlpProxy: (agent: string, event?: string) => Promise<void>; policy: unknown };
      expect(deps.policy).toBeInstanceOf(LocalPolicy);
      await deps.ensureOtlpProxy('claude-code-otlp', 'Stop');
      expect(ensureLocalOtlpProxy).toHaveBeenCalledWith(expect.any(Function), 'claude-code-otlp', 'Stop');
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
    } finally {
      await logger.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('keeps process.exitCode at 0 when ensureOtlpProxy rejects (daemon start failure)', async () => {
    vi.mocked(ensureOtlpProxy).mockRejectedValueOnce(new Error('Daemon failed to start within 5 seconds'));
    vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue(new TrackedNoopAdapter());

    await createHookCommand().parseAsync(['--agent', 'claude-code-otlp'], { from: 'user' });

    expect(process.exitCode).toBe(0);
  });
});

describe('hook command stored-credentials wiring', () => {
  const superseded = vi.fn().mockResolvedValue(false);
  const TMP = join(tmpdir(), `codemie-hook-wiring-${process.pid}`);
  let codemieHome: string;
  let previousHome: string | undefined;
  const baseConfig = {
    agentName: 'claude',
    provider: 'ai-run-sso',
    ssoUrl: 'https://sso.example.invalid',
    syncApiUrl: 'https://api.example.invalid',
    env: { SOME_ENV: 'x' } as NodeJS.ProcessEnv,
  };
  const providerArgs = { provider: 'ai-run-sso' };

  beforeEach(() => {
    vi.clearAllMocks();
    metricsSenderOptions.length = 0;
    previousHome = process.env.CODEMIE_HOME;
    codemieHome = mkdtempSync(join(tmpdir(), 'codemie-hook-wiring-home-'));
    process.env.CODEMIE_HOME = codemieHome;
    mkdirSync(TMP, { recursive: true });
    mkdirSync(getCodemiePath('sessions'), { recursive: true });
    readAnalyticsCookieAuth.mockResolvedValue({ cookies: 'a=1; b=2', credentialsSuperseded: superseded });
  });

  afterEach(async () => {
    rmSync(TMP, { recursive: true, force: true });
    if (previousHome === undefined) {
      delete process.env.CODEMIE_HOME;
    } else {
      process.env.CODEMIE_HOME = previousHome;
    }
    // The logger keeps its log file open under the temp home; Windows cannot remove the folder until it is released.
    await logger.close();
    rmSync(codemieHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    vi.restoreAllMocks();
  });

  async function runSessionStart(sessionId: string, config: Partial<HookProcessingConfig> = {}): Promise<void> {
    const transcript = join(TMP, `${sessionId}.jsonl`);
    writeFileSync(transcript, '{"type":"user"}\n');
    rmSync(getSessionPath(sessionId), { force: true });
    const event = {
      session_id: `agent-${sessionId}`,
      hook_event_name: 'SessionStart',
      transcript_path: transcript,
      permission_mode: 'default',
      cwd: process.cwd(),
      source: 'startup',
    } as unknown as BaseHookEvent;
    await processEvent(event, { ...baseConfig, sessionId, ...config });
  }

  async function runSessionEnd(sessionId: string, config: Partial<HookProcessingConfig> = {}): Promise<void> {
    rmSync(getSessionPath(sessionId), { force: true });
    writeFileSync(
      getSessionPath(sessionId),
      JSON.stringify({
        sessionId,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now() - 1000,
        workingDirectory: process.cwd(),
        gitBranch: 'record-branch',
        status: 'active',
        activeDurationMs: 0,
        correlation: { status: 'matched', agentSessionId: `agent-${sessionId}`, agentSessionFile: join(TMP, 'x.jsonl'), retryCount: 0 },
      })
    );
    const event = {
      session_id: `agent-${sessionId}`,
      hook_event_name: 'SessionEnd',
      transcript_path: join(TMP, 'x.jsonl'),
      permission_mode: 'default',
      cwd: process.cwd(),
      reason: 'exit',
    } as unknown as BaseHookEvent;
    await processEvent(event, { ...baseConfig, sessionId, ...config });
  }

  async function runStop(sessionId: string, config: Partial<HookProcessingConfig> = {}): Promise<Record<string, unknown>> {
    // Stop is deferred while no session record exists, so write the record SessionStart would have created.
    rmSync(getSessionPath(sessionId), { force: true });
    writeFileSync(
      getSessionPath(sessionId),
      JSON.stringify({
        sessionId,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now() - 1000,
        workingDirectory: process.cwd(),
        gitBranch: 'record-branch',
        status: 'active',
        activeDurationMs: 0,
        correlation: { status: 'matched', agentSessionId: `agent-${sessionId}`, agentSessionFile: join(TMP, 'x.jsonl'), retryCount: 0 },
      })
    );
    const processSession = vi.fn().mockResolvedValue({ success: true, totalRecords: 0, failedProcessors: [], processors: {} });
    vi.spyOn(AgentRegistry, 'getAgent').mockReturnValue({ getSessionAdapter: () => ({ processSession }) } as never);
    const event = {
      session_id: `agent-${sessionId}`,
      hook_event_name: 'Stop',
      transcript_path: join(TMP, 'x.jsonl'),
      permission_mode: 'default',
      cwd: process.cwd(),
    } as unknown as BaseHookEvent;
    await processEvent(event, { ...baseConfig, sessionId, apiBaseUrl: 'https://api.example.invalid', ...config });
    expect(processSession).toHaveBeenCalled();
    return processSession.mock.calls[0][2] as Record<string, unknown>;
  }

  it('sync context takes cookies and the superseded callback from the helper', async () => {
    const context = await runStop('wiring-sync');

    expect(readAnalyticsCookieAuth).toHaveBeenCalledWith(baseConfig.ssoUrl, baseConfig.env, providerArgs);
    expect(context.cookies).toBe('a=1; b=2');
    expect(context.credentialsSuperseded).toBe(superseded);
  });

  it('sync context with preset cookies reads nothing and carries no callback', async () => {
    const context = await runStop('wiring-sync-preset', { cookies: 'preset=1' });

    expect(readAnalyticsCookieAuth).not.toHaveBeenCalled();
    expect(context.cookies).toBe('preset=1');
    expect(context.credentialsSuperseded).toBeUndefined();
  });

  it('sync context with an API key carries no callback', async () => {
    const context = await runStop('wiring-sync-apikey', { apiKey: 'local-key' });

    expect(context.apiKey).toBe('local-key');
    expect(context.credentialsSuperseded).toBeUndefined();
  });

  it('sync context stays empty when the helper finds nothing', async () => {
    readAnalyticsCookieAuth.mockResolvedValue({ cookies: '', credentialsSuperseded: superseded });

    const context = await runStop('wiring-sync-empty');

    expect(context.cookies).toBe('');
  });

  it('SessionStart sender takes cookies and the callback from the helper', async () => {
    await runSessionStart('wiring-start');

    expect(readAnalyticsCookieAuth).toHaveBeenCalledWith(baseConfig.ssoUrl, baseConfig.env, providerArgs);
    expect(metricsSenderOptions).toHaveLength(1);
    expect(metricsSenderOptions[0]).toMatchObject({ cookies: 'a=1; b=2', credentialsSuperseded: superseded });
    expect(sendSessionStart).toHaveBeenCalledTimes(1);
  });

  it('SessionStart with preset cookies uses them and carries no callback', async () => {
    await runSessionStart('wiring-start-preset', { cookies: 'preset=1' });

    expect(readAnalyticsCookieAuth).not.toHaveBeenCalled();
    expect(metricsSenderOptions[0]).toMatchObject({ cookies: 'preset=1' });
    expect(metricsSenderOptions[0].credentialsSuperseded).toBeUndefined();
  });

  it('SessionStart sends nothing when the helper finds no cookies', async () => {
    readAnalyticsCookieAuth.mockResolvedValue({ cookies: '', credentialsSuperseded: superseded });

    await runSessionStart('wiring-start-empty');

    expect(metricsSenderOptions).toHaveLength(0);
    expect(sendSessionStart).not.toHaveBeenCalled();
  });

  it('SessionEnd sender takes cookies and the callback from the helper', async () => {
    await runSessionEnd('wiring-end');

    expect(readAnalyticsCookieAuth).toHaveBeenCalledWith(baseConfig.ssoUrl, baseConfig.env, providerArgs);
    expect(metricsSenderOptions).toHaveLength(1);
    expect(metricsSenderOptions[0]).toMatchObject({ cookies: 'a=1; b=2', credentialsSuperseded: superseded });
    expect(sendSessionEnd).toHaveBeenCalledTimes(1);
    expect(sendSessionEnd.mock.calls[0][0]).toMatchObject({ gitBranch: 'record-branch' });
  });

  it('SessionEnd with preset cookies uses them and carries no callback', async () => {
    await runSessionEnd('wiring-end-preset', { cookies: 'preset=1' });

    expect(metricsSenderOptions[0]).toMatchObject({ cookies: 'preset=1' });
    expect(metricsSenderOptions[0].credentialsSuperseded).toBeUndefined();
  });

  it('SessionEnd sends nothing when the helper finds no cookies', async () => {
    readAnalyticsCookieAuth.mockResolvedValue({ cookies: '', credentialsSuperseded: superseded });

    await runSessionEnd('wiring-end-empty');

    expect(metricsSenderOptions).toHaveLength(0);
    expect(sendSessionEnd).not.toHaveBeenCalled();
  });
});
