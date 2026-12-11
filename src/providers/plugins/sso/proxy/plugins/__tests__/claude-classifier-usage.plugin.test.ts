/**
 * Wires together Tasks 1-4 (detection, cwd resolution, event building/idempotency, pending
 * queue) into the proxy's interceptor pipeline. Every imported module is mocked here — these
 * tests cover only this plugin's own wiring: detection gating, header-then-body-fallback for
 * the model name, SSE per-field usage merging, the fire-and-forget finalize path, and the
 * "any request in a session with something pending" re-resolution trigger.
 * @group unit
 */

import { IncomingMessage } from 'http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'stream';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PluginContext, ProxyInterceptor, UpstreamResponseTools } from '../types.js';
import type { ProxyContext } from '../../proxy-types.js';
import { logger } from '../../../../../../utils/logger.js';

vi.mock('../claude-classifier-usage.detection.js');
vi.mock('../claude-classifier-usage.cwd.js');
vi.mock('../claude-classifier-usage.record.js');
vi.mock('../claude-classifier-usage.pending.js');
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js');
vi.mock('@/agents/core/session-id.js');
vi.mock('@/agents/core/identity-resolver.js');
vi.mock('@/agents/plugins/utils.js');

import { isClassifierRequest } from '../claude-classifier-usage.detection.js';
import { resolveSessionCwd, resolveSessionHookFields } from '../claude-classifier-usage.cwd.js';
import { buildClassifierUsageEvent, isClassifierUsageRecorded } from '../claude-classifier-usage.record.js';
import {
  holdPendingClassifierUsage,
  holdUndeliveredClassifierUsage,
  hasPendingClassifierUsage,
  resolvePendingClassifierUsageForSession,
} from '../claude-classifier-usage.pending.js';
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS } from '@/agents/plugins/claude/claude-auto-mode-providers.js';
import { SessionProxyPolicy } from '@/agents/core/collection-policy.js';
import { ClaudeClassifierUsagePlugin } from '../claude-classifier-usage.plugin.js';

function createPluginContext(provider = 'ai-run-sso', configOverrides: Partial<PluginContext['config']> = {}): PluginContext {
  return {
    config: {
      targetApiUrl: 'https://api.example.com',
      provider,
      ...configOverrides,
    },
    logger,
  };
}

function createProxyContext(
  headers: Record<string, string> = {},
  requestBody: Buffer | null = null,
  requestId = 'req-1'
): ProxyContext {
  return {
    requestId,
    sessionId: 'proxy-launch-session',
    agentName: 'claude',
    method: 'POST',
    url: '/v1/messages',
    headers,
    requestBody,
    requestStartTime: Date.now(),
    metadata: {},
  };
}

function makeResponse(headers: Record<string, string> = {}, statusCode = 200): IncomingMessage {
  const stream = Readable.from([]) as IncomingMessage;
  stream.statusCode = statusCode;
  stream.statusMessage = 'OK';
  stream.headers = headers;
  return stream;
}

function createTools(
  bodyBuffer: Buffer = Buffer.from('{}', 'utf-8')
): UpstreamResponseTools & {
  readBody: ReturnType<typeof vi.fn<[IncomingMessage], Promise<Buffer>>>;
  retry: ReturnType<typeof vi.fn<[Buffer | null | undefined], Promise<IncomingMessage>>>;
  fromBuffer: ReturnType<typeof vi.fn<[IncomingMessage, Buffer], IncomingMessage>>;
} {
  return {
    readBody: vi.fn(async () => bodyBuffer),
    retry: vi.fn(async () => makeResponse()),
    fromBuffer: vi.fn((_upstream, _body: Buffer) => makeResponse()),
  };
}

const EMPTY_RESPONSE_METADATA = { statusCode: 200, statusMessage: 'OK', headers: {}, bytesSent: 0, durationMs: 1 };

describe('ClaudeClassifierUsagePlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isClassifierRequest).mockReturnValue(false);
    vi.mocked(isSafeSessionId).mockReturnValue(true);
    vi.mocked(hasPendingClassifierUsage).mockReturnValue(false);
    vi.mocked(resolveSessionCwd).mockResolvedValue('/x');
    vi.mocked(resolveSessionHookFields).mockResolvedValue(undefined);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: true, reason: 'tracked' });
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(false);
    vi.mocked(resolveEmailFromCredentials).mockReturnValue('fallback@b.com');
    vi.mocked(forwardOtlpEventsToSpool).mockResolvedValue(true);
    vi.mocked(resolvePendingClassifierUsageForSession).mockResolvedValue(undefined);
    vi.mocked(buildClassifierUsageEvent).mockImplementation((input) => ({ ...input, _built: true }));
  });

  it('(a) createInterceptor throws when the provider is not in AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS', async () => {
    expect(AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS.has('ai-run-sso')).toBe(true);
    const plugin = new ClaudeClassifierUsagePlugin();

    await expect(plugin.createInterceptor(createPluginContext('some-other-provider'))).rejects.toThrow(
      /disabled/i
    );
  });

  it('(b) records a non-SSE classifier call using the litellm model-name header and the originally-requested model', async () => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'requested-model' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-b'
    );

    await interceptor.onRequest!(context);
    expect(context.metadata.isClassifierCall).toBe(true);

    const responseBody = Buffer.from(
      JSON.stringify({
        usage: {
          input_tokens: 11,
          output_tokens: 22,
          cache_read_input_tokens: 3,
          cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 },
        },
        stop_reason: 'end_turn',
      }),
      'utf-8'
    );
    const upstream = makeResponse({
      'content-type': 'application/json',
      'x-litellm-model-name': 'litellm-backend-id',
    });
    const tools = createTools(responseBody);

    await interceptor.onUpstreamResponse!(context, upstream, tools);
    expect(tools.readBody).toHaveBeenCalledWith(upstream);
    expect(context.metadata.classifierModel).toBe('litellm-backend-id');

    await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
      context
    );

    expect(buildClassifierUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'litellm-backend-id', modelRaw: 'requested-model' })
    );
    const builtEvent = vi.mocked(buildClassifierUsageEvent).mock.results[0].value;
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledWith([builtEvent], CLAUDE_CODE_OTLP_AGENT_NAME);
  });

  it('(c) leaves an ordinary (non-classifier) call completely untouched', async () => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(false);

    const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-c'
    );

    await interceptor.onRequest!(context);
    expect(context.metadata.isClassifierCall).toBe(false);

    const upstream = makeResponse({ 'content-type': 'application/json' });
    const tools = createTools();
    const result = await interceptor.onUpstreamResponse!(context, upstream, tools);
    expect(result).toBe(upstream);
    expect(tools.readBody).not.toHaveBeenCalled();

    const chunk = Buffer.from('chunk-bytes', 'utf-8');
    const resultChunk = await interceptor.onResponseChunk!(context, chunk);
    expect(resultChunk).toBe(chunk);

    await interceptor.onResponseComplete!(context, EMPTY_RESPONSE_METADATA);

    expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
  });

  it('(d) merges SSE usage per field across message_start/message_delta and completes on message_stop', async () => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'requested-model' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-d'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({
      'content-type': 'text/event-stream',
      'x-litellm-model-name': 'sse-litellm-model',
    });
    const tools = createTools();
    const result = await interceptor.onUpstreamResponse!(context, upstream, tools);
    expect(result).toBe(upstream);
    expect(tools.readBody).not.toHaveBeenCalled();

    const chunk1 = Buffer.from(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":5,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":3},"output_tokens":10}}}\n\n',
      'utf-8'
    );
    const chunk2 = Buffer.from('data: {"type":"message_delta","usage":{"output_tokens":25}}\n\n', 'utf-8');
    const chunk3 = Buffer.from('data: {"type":"message_stop"}\n\n', 'utf-8');

    expect(await interceptor.onResponseChunk!(context, chunk1)).toBe(chunk1);
    expect(await interceptor.onResponseChunk!(context, chunk2)).toBe(chunk2);
    expect(await interceptor.onResponseChunk!(context, chunk3)).toBe(chunk3);

    expect(context.metadata.classifierUsageComplete).toBe(true);

    await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
      context
    );

    expect(buildClassifierUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: {
          inputTokens: 100,
          outputTokens: 25,
          cacheReadTokens: 5,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 3,
        },
      })
    );
  });

  describe('(e) missing or unsafe session id blocks emission entirely', () => {
    it('no x-claude-code-session-id header at all', async () => {
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext({ 'content-type': 'application/json' }, requestBody, 'req-e1');
      await interceptor.onRequest!(context);

      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: {}, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
      expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
      expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
    });

    it('session id fails isSafeSessionId', async () => {
      vi.mocked(isSafeSessionId).mockImplementation((id: string) => id !== 'bad/session');
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext(
        { 'content-type': 'application/json', 'x-claude-code-session-id': 'bad/session' },
        requestBody,
        'req-e2'
      );
      await interceptor.onRequest!(context);

      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: {}, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
      expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
      expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
    });
  });

  it('(f) an incomplete SSE stream (no message_stop) never reaches finalize', async () => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-f'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({ 'content-type': 'text/event-stream' });
    const tools = createTools();
    await interceptor.onUpstreamResponse!(context, upstream, tools);

    const chunk1 = Buffer.from(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":100}}}\n\n',
      'utf-8'
    );
    await interceptor.onResponseChunk!(context, chunk1);
    expect(context.metadata.classifierUsageComplete).toBeUndefined();

    await interceptor.onResponseComplete!(context, EMPTY_RESPONSE_METADATA);

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
  });

  it('(g) holds the event pending when cwd is not yet resolvable, and never forwards it', async () => {
    vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-g'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({ 'content-type': 'application/json' });
    const tools = createTools(
      Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8')
    );
    await interceptor.onUpstreamResponse!(context, upstream, tools);

    await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
      context
    );

    const builtEvent = vi.mocked(buildClassifierUsageEvent).mock.results[0].value;
    expect(holdPendingClassifierUsage).toHaveBeenCalledTimes(1);
    expect(holdPendingClassifierUsage).toHaveBeenCalledWith('s1', 'req-g', builtEvent);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  async function runNonSse(headers: Record<string, string>, body: Buffer, configOverrides = {}): Promise<void> {
    const interceptor = await new ClaudeClassifierUsagePlugin().createInterceptor(
      createPluginContext('ai-run-sso', configOverrides)
    );
    vi.mocked(isClassifierRequest).mockReturnValue(true);
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8'),
      'req-q'
    );
    await interceptor.onRequest!(context);
    await interceptor.onUpstreamResponse!(context, makeResponse(headers), createTools(body));
    await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
      context
    );
  }

  it('(h) holds a record whose delivery fails, without a spool check on first delivery', async () => {
    vi.mocked(forwardOtlpEventsToSpool).mockResolvedValue(false);

    await runNonSse({ 'content-type': 'application/json' }, Buffer.from('{"usage":{"input_tokens":1}}'));

    expect(isClassifierUsageRecorded).not.toHaveBeenCalled();
    expect(holdUndeliveredClassifierUsage).toHaveBeenCalledWith('s1', 'req-q', expect.anything(), {
      deliver: expect.any(Function),
    });
  });

  it('(q) decodes a compressed response before parsing it', async () => {
    await runNonSse(
      { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      gzipSync('{"usage":{"input_tokens":7}}')
    );

    expect(buildClassifierUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.objectContaining({ inputTokens: 7 }) })
    );
  });

  it('(r) counts the aggregate cache write as 5m when the per-TTL split is absent', async () => {
    await runNonSse({ 'content-type': 'application/json' }, Buffer.from('{"usage":{"cache_creation_input_tokens":25}}'));

    expect(buildClassifierUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.objectContaining({ cacheCreation5mTokens: 25, cacheCreation1hTokens: 0 }) })
    );
  });

  it('(s) reads SSE lines cut by chunk boundaries', async () => {
    const interceptor = await new ClaudeClassifierUsagePlugin().createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      Buffer.from('{"model":"m"}'),
      'req-s'
    );
    await interceptor.onRequest!(context);
    await interceptor.onUpstreamResponse!(context, makeResponse({ 'content-type': 'text/event-stream' }), createTools());

    const stream =
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\ndata: {"type":"message_stop"}\n\n';
    for (let i = 0; i < stream.length; i += 9) {
      await interceptor.onResponseChunk!(context, Buffer.from(stream.slice(i, i + 9)));
    }

    expect(context.metadata.classifierUsage).toMatchObject({ inputTokens: 5 });
    expect(context.metadata.classifierUsageComplete).toBe(true);
  });

  it('(j) an SSE error event drops the call: nothing is finalized or forwarded', async () => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'requested-model' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-j'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({ 'content-type': 'text/event-stream' });
    const tools = createTools();
    await interceptor.onUpstreamResponse!(context, upstream, tools);

    const chunk1 = Buffer.from(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
      'utf-8'
    );
    const chunk2 = Buffer.from(
      'data: {"type":"error","error":{"type":"overloaded_error","message":"boom"}}\n\n',
      'utf-8'
    );
    await interceptor.onResponseChunk!(context, chunk1);
    await interceptor.onResponseChunk!(context, chunk2);

    await interceptor.onResponseComplete!(context, EMPTY_RESPONSE_METADATA);

    expect(context.metadata.classifierUsageComplete).toBeUndefined();
    expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it.each([
    ['a 429 with a JSON body', 429, { error: { message: 'throttled' } }],
    ['a 200 with a type: "error" body', 200, { type: 'error', error: { type: 'overloaded_error' } }],
  ])('(p) %s is never recorded', async (_name, statusCode, body) => {
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      Buffer.from(JSON.stringify({ model: 'requested-model' }), 'utf-8'),
      'req-p'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({ 'content-type': 'application/json' }, statusCode);
    await interceptor.onUpstreamResponse!(context, upstream, createTools(Buffer.from(JSON.stringify(body), 'utf-8')));
    await interceptor.onResponseComplete!(context, EMPTY_RESPONSE_METADATA);

    expect(context.metadata.classifierUsageComplete).toBeUndefined();
    expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('(k) the immediate (cwd-already-resolvable) path never forwards when the consent gate marks the session untracked', async () => {
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: false, reason: 'not-in-allowlist' });
    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());
    vi.mocked(isClassifierRequest).mockReturnValue(true);

    const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-k'
    );
    await interceptor.onRequest!(context);

    const upstream = makeResponse({ 'content-type': 'application/json' });
    const tools = createTools(
      Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8')
    );
    await interceptor.onUpstreamResponse!(context, upstream, tools);

    await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
      context
    );

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
  });

  it('(i) re-triggers pending resolution for ANY request in a session with something pending, not only classifier ones', async () => {
    vi.mocked(hasPendingClassifierUsage).mockImplementation((sessionId: string) => sessionId === 's1');
    vi.mocked(isClassifierRequest).mockReturnValue(false);

    const plugin = new ClaudeClassifierUsagePlugin();
    const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext());

    const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
    const context = createProxyContext(
      { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
      requestBody,
      'req-i'
    );

    await interceptor.onRequest!(context);
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    expect(resolvePendingClassifierUsageForSession).toHaveBeenCalledWith('s1');
  });

  describe('session-proxy fix-up (EPMCDME-18309, #956)', () => {
    const destination = { project: 'p1', environmentUrl: 'https://env.example.com', owner: 'owner@x.com' };

    it('(l) a session-proxy launch (analyticsDestination + analyticsKey) forwards immediately through its own intake, never waiting on cwd', async () => {
      vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(
        createPluginContext('ai-run-sso', { analyticsDestination: destination, analyticsKey: 'launch-key', host: '127.0.0.1', port: 54321 })
      );
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext(
        { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
        requestBody,
        'req-l'
      );
      await interceptor.onRequest!(context);
      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      // Never held pending: a session proxy's main usage write never waits on cwd either.
      expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
      expect(evaluateClaudeAnalyticsGate).toHaveBeenCalledWith(undefined, expect.any(SessionProxyPolicy));
      expect(resolveSessionHookFields).toHaveBeenCalledWith('s1', destination);
      expect(isClassifierUsageRecorded).not.toHaveBeenCalled();

      const builtEvent = vi.mocked(buildClassifierUsageEvent).mock.results[0].value;
      expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
      expect(forwardOtlpEventsToSpool).toHaveBeenCalledWith([builtEvent], CLAUDE_CODE_OTLP_AGENT_NAME, {
        destination: { ...destination, source: 'session-proxy' },
        intake: { url: 'http://127.0.0.1:54321', key: 'launch-key' },
      });
    });

    it('(m) a session-proxy launch still drops the call when SessionProxyPolicy somehow leaves it untracked', async () => {
      vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: false, reason: 'not-in-allowlist' });
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(
        createPluginContext('ai-run-sso', { analyticsDestination: destination, analyticsKey: 'launch-key', port: 1 })
      );
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext(
        { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
        requestBody,
        'req-m'
      );
      await interceptor.onRequest!(context);
      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
      expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
    });

    it('(n) a JWT launch (authMethod: "jwt") records nothing — no cwd lookup, no idempotency check, no build, no forward', async () => {
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(
        createPluginContext('ai-run-sso', { authMethod: 'jwt' })
      );
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext(
        { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
        requestBody,
        'req-n'
      );
      await interceptor.onRequest!(context);
      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      expect(isClassifierUsageRecorded).not.toHaveBeenCalled();
      expect(buildClassifierUsageEvent).not.toHaveBeenCalled();
      expect(holdPendingClassifierUsage).not.toHaveBeenCalled();
      expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    });

    it('(o) an SSO launch whose owner never resolved (no analyticsDestination/analyticsKey) keeps the old root-spool, cwd-gated behaviour', async () => {
      vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
      const plugin = new ClaudeClassifierUsagePlugin();
      const interceptor: ProxyInterceptor = await plugin.createInterceptor(createPluginContext('ai-run-sso', {}));
      vi.mocked(isClassifierRequest).mockReturnValue(true);

      const requestBody = Buffer.from(JSON.stringify({ model: 'm' }), 'utf-8');
      const context = createProxyContext(
        { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
        requestBody,
        'req-o'
      );
      await interceptor.onRequest!(context);
      const upstream = makeResponse({ 'content-type': 'application/json' });
      const tools = createTools(Buffer.from(JSON.stringify({ usage: { input_tokens: 1 }, stop_reason: 'end_turn' }), 'utf-8'));
      await interceptor.onUpstreamResponse!(context, upstream, tools);

      await (interceptor as unknown as { finalizeClassifierUsage(c: ProxyContext): Promise<void> }).finalizeClassifierUsage(
        context
      );

      expect(resolveSessionHookFields).toHaveBeenCalledWith('s1', undefined);
      expect(holdPendingClassifierUsage).toHaveBeenCalledTimes(1);
      expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    });
  });
});
