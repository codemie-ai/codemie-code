/**
 * Profile Model Follower Plugin Tests
 *
 * Verifies the mid-session model switch for Gemini CLI, GitHub Copilot CLI, Kimi Code and
 * OpenWiki: the plugin re-reads the active profile and rewrites a request that still names
 * the launch model to the profile's current active model — but only once the profile has
 * actually moved off the active model it first observed, never on the strength of a
 * `--model`/`CODEMIE_MODEL` override alone (CR: a running session's active model used to be
 * compared against the launch model, so an override that deliberately differed from the
 * profile's saved model was overwritten on the very first request).
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProfileModelFollowerPlugin } from '../profile-model-follower.plugin.js';
import { PluginContext, ProxyInterceptor } from '../types.js';
import { ProxyContext } from '../../proxy-types.js';
import { logger } from '../../../../../../utils/logger.js';

const { getProfileForModelSwitch } = vi.hoisted(() => ({ getProfileForModelSwitch: vi.fn() }));
vi.mock('../../../../../../utils/config.js', () => ({
  ConfigLoader: { getProfileForModelSwitch },
  resolveAgentModelSet: (profile: { agentModels?: Record<string, unknown> }, agent: string) =>
    profile.agentModels?.[agent],
}));

function createContext(clientType: string, model: string): PluginContext {
  return {
    config: { targetApiUrl: 'https://api.example.com', profile: 'my-test', clientType, model },
    logger,
    profileConfig: { agentModels: { placeholder: {} } } as never,
  };
}

function createProxyContext(url: string, body: Record<string, unknown> | null): ProxyContext {
  const requestBody = body ? Buffer.from(JSON.stringify(body), 'utf-8') : null;
  return {
    requestId: 'req',
    sessionId: 'session',
    agentName: 'test-agent',
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      ...(requestBody && { 'content-length': String(requestBody.length) }),
    },
    requestBody,
    requestStartTime: Date.now(),
    metadata: {},
  };
}

async function createInterceptor(clientType: string, model: string): Promise<ProxyInterceptor> {
  return new ProfileModelFollowerPlugin().createInterceptor(createContext(clientType, model));
}

function mockActiveModel(agent: string, models: string[], activeModel: string): void {
  getProfileForModelSwitch.mockResolvedValue({ agentModels: { [agent]: { models, activeModel } } });
}

/**
 * Builds an interceptor and takes it through the real two-phase flow: a first request that
 * establishes the baseline (the profile read at launch — same as `launchModel` unless the
 * session started with an override), then, once a later profile read reports a different
 * active model (a real `models switch`), advances past the re-read TTL so the next request
 * picks it up.
 */
async function switchedInterceptor(
  clientType: string,
  agent: string,
  models: string[],
  launchModel: string,
  baselineActiveModel: string,
  switchedActiveModel: string
): Promise<ProxyInterceptor> {
  mockActiveModel(agent, models, baselineActiveModel);
  const interceptor = await createInterceptor(clientType, launchModel);
  await interceptor.onRequest!(createProxyContext('/baseline', { model: launchModel }));

  mockActiveModel(agent, models, switchedActiveModel);
  await vi.advanceTimersByTimeAsync(1001); // past ACTIVE_MODEL_TTL_MS
  return interceptor;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ProfileModelFollowerPlugin.createInterceptor', () => {
  it('is disabled for a client type it does not follow', async () => {
    await expect(
      new ProfileModelFollowerPlugin().createInterceptor(createContext('codemie-claude', 'claude-sonnet-5'))
    ).rejects.toThrow('Plugin disabled for agent');
  });

  it('is disabled when the profile has no agentModels (legacy profile)', async () => {
    const context = createContext('codemie-kimi', 'kimi-k2');
    context.profileConfig = {} as never;
    await expect(new ProfileModelFollowerPlugin().createInterceptor(context)).rejects.toThrow('Plugin disabled for agent');
  });
});

describe('ProfileModelFollowerPlugin body rewrite (Kimi, OpenWiki)', () => {
  it('leaves a request alone before any switch', async () => {
    mockActiveModel('kimi', ['kimi-k2'], 'kimi-k2');
    const interceptor = await createInterceptor('codemie-kimi', 'kimi-k2');

    const context = createProxyContext('/v1/chat/completions', { model: 'kimi-k2' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('kimi-k2');
  });

  it('does not treat a --model override as a switch on the first request (CR)', async () => {
    // Launched with --model kimi-k2, overriding the profile's saved kimi-k2.5: the baseline
    // read on this very first request must not be mistaken for a switch away from the launch
    // model, or the override is silently discarded before the user ever sent a message.
    mockActiveModel('kimi', ['kimi-k2', 'kimi-k2.5'], 'kimi-k2.5');
    const interceptor = await createInterceptor('codemie-kimi', 'kimi-k2');

    const context = createProxyContext('/v1/chat/completions', { model: 'kimi-k2' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('kimi-k2');
  });

  it('rewrites the model to the profile active model once actually switched', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-kimi', 'kimi', ['kimi-k2', 'kimi-k2.5'], 'kimi-k2', 'kimi-k2', 'kimi-k2.5'
    );

    const context = createProxyContext('/v1/chat/completions', { model: 'kimi-k2' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('kimi-k2.5');
  });

  it('leaves a request naming a different model alone (the agent picked it itself)', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-openwiki', 'openwiki', ['gpt-5-mini', 'gpt-4.1-mini'], 'gpt-5-mini', 'gpt-5-mini', 'gpt-4.1-mini'
    );

    const context = createProxyContext('/v1/chat/completions', { model: 'some-other-model' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('some-other-model');
  });

  it('keeps rewriting to the active model on every later request once switched', async () => {
    const interceptor = await switchedInterceptor('codemie-openwiki', 'openwiki', ['a', 'b'], 'a', 'a', 'b');
    await interceptor.onRequest!(createProxyContext('/x', { model: 'a' }));

    // A later turn that still names the launch model (e.g. a retried request) keeps
    // following, not just the one request right after the switch.
    const context = createProxyContext('/x', { model: 'a' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('b');
  });

  it('keeps rewriting even after switching back to the baseline, once latched', async () => {
    const interceptor = await switchedInterceptor('codemie-openwiki', 'openwiki', ['a', 'b'], 'a', 'a', 'b');
    await interceptor.onRequest!(createProxyContext('/x', { model: 'a' })); // latches "switched"

    mockActiveModel('openwiki', ['a', 'b'], 'a'); // switched back to the baseline
    await vi.advanceTimersByTimeAsync(1001);

    const context = createProxyContext('/x', { model: 'a' });
    await interceptor.onRequest!(context);

    // Even though the active model is now the baseline again, the rewrite still runs (a
    // no-op here since both sides equal 'a') rather than being skipped as "never switched" —
    // proven by requiring a profile re-read to happen at all.
    expect(getProfileForModelSwitch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(context.requestBody!.toString()).model).toBe('a');
  });
});

describe('ProfileModelFollowerPlugin URL rewrite (Gemini)', () => {
  it('rewrites the streamGenerateContent path to the active model', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-gemini', 'gemini', ['gemini-a', 'gemini-b'], 'gemini-a', 'gemini-a', 'gemini-b'
    );

    // Gemini CLI remaps the launch model name before sending, so the path carries a
    // different concrete id than launchModel; the rewrite matches by method, not name.
    const context = createProxyContext('/v1beta/models/gemini-a-remapped:streamGenerateContent?alt=sse', null);
    await interceptor.onRequest!(context);

    expect(context.url).toBe('/v1beta/models/gemini-b:streamGenerateContent?alt=sse');
  });

  it('leaves a non-streamGenerateContent (utility) call alone', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-gemini', 'gemini', ['gemini-a', 'gemini-b'], 'gemini-a', 'gemini-a', 'gemini-b'
    );

    const context = createProxyContext('/v1beta/models/gemini-a:generateContent', null);
    await interceptor.onRequest!(context);

    expect(context.url).toBe('/v1beta/models/gemini-a:generateContent');
  });
});

describe('ProfileModelFollowerPlugin Copilot CLI cross-family guard', () => {
  it('does not switch across the Claude/GPT family boundary', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-copilot', 'copilot-cli', ['gpt-5', 'claude-sonnet-5'], 'gpt-5', 'gpt-5', 'claude-sonnet-5'
    );
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

    const context = createProxyContext('/responses', { model: 'gpt-5' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('gpt-5');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('cannot change between Claude and GPT models'));
  });

  it('switches within the same family (Claude to Claude)', async () => {
    const interceptor = await switchedInterceptor(
      'codemie-copilot', 'copilot-cli', ['claude-4-5-sonnet', 'claude-sonnet-5-5'],
      'claude-4-5-sonnet', 'claude-4-5-sonnet', 'claude-sonnet-5-5'
    );

    const context = createProxyContext('/responses', { model: 'claude-4-5-sonnet' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('claude-sonnet-5-5');
  });
});

describe('ProfileModelFollowerPlugin profile re-read', () => {
  it('re-reads the profile at most once within the TTL window', async () => {
    mockActiveModel('kimi', ['kimi-k2', 'kimi-k2.5'], 'kimi-k2.5');
    const interceptor = await createInterceptor('codemie-kimi', 'kimi-k2');

    await interceptor.onRequest!(createProxyContext('/x', { model: 'kimi-k2' }));
    await interceptor.onRequest!(createProxyContext('/x', { model: 'kimi-k2.5' }));

    expect(getProfileForModelSwitch).toHaveBeenCalledTimes(1);
  });

  it('keeps the current model when the profile cannot be re-read', async () => {
    getProfileForModelSwitch.mockRejectedValue(new Error('config read failed'));
    const interceptor = await createInterceptor('codemie-kimi', 'kimi-k2');

    const context = createProxyContext('/x', { model: 'kimi-k2' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('kimi-k2');
  });

  it('never looks switched when the profile can never be read (no baseline to compare against)', async () => {
    getProfileForModelSwitch.mockRejectedValue(new Error('config read failed'));
    const interceptor = await createInterceptor('codemie-kimi', 'kimi-k2');

    await interceptor.onRequest!(createProxyContext('/x', { model: 'kimi-k2' }));
    await vi.advanceTimersByTimeAsync(1001);
    const context = createProxyContext('/x', { model: 'kimi-k2' });
    await interceptor.onRequest!(context);

    expect(JSON.parse(context.requestBody!.toString()).model).toBe('kimi-k2');
  });
});
