/**
 * The gateway's 426 version gate keeps its status and detail, and gains guidance that matches
 * the install type; everything else about the response passes through untouched.
 * @group unit
 */
import { IncomingMessage } from 'http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'stream';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PluginContext, UpstreamResponseTools } from '../types.js';
import type { ProxyContext } from '../../proxy-types.js';
import { logger } from '../../../../../../utils/logger.js';

vi.mock('@/utils/cli-updater.js', () => ({
  isCodemieConnectInstall: vi.fn(),
}));
vi.mock('@/utils/version-gate-cache.js', () => ({
  writeVersionGateCache: vi.fn(),
}));

import {
  VersionGatePlugin,
  versionGateGuidance,
  VERSION_GATE_DETAIL,
  REQUIRED_VERSION,
} from '../version-gate.plugin.js';
import { isCodemieConnectInstall } from '@/utils/cli-updater.js';
import { writeVersionGateCache } from '@/utils/version-gate-cache.js';
import { getPluginRegistry } from '../registry.js';

/** The gateway's exact 426 shape from the 2026-12-11 incident (CLI 0.16.8, floor 0.17.2). */
const GATE_DETAIL =
  "Unsupported CodeMie CLI version '0.16.8'. Please upgrade to CodeMie CLI 0.17.2 or higher.\nRun: npm install -g @codemieai/code";
const GATE_BODY = JSON.stringify({ detail: GATE_DETAIL });

function response(statusCode: number, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from([]) as IncomingMessage;
  stream.statusCode = statusCode;
  stream.statusMessage = statusCode === 426 ? 'Upgrade Required' : 'OK';
  stream.headers = headers;
  return stream;
}

/** Mirrors the proxy's createBufferedResponse: copied status/headers, fresh content-length, body stashed. */
function createTools(body: Buffer): UpstreamResponseTools & {
  readBody: ReturnType<typeof vi.fn<[IncomingMessage], Promise<Buffer>>>;
  retry: ReturnType<typeof vi.fn<[Buffer | null | undefined], Promise<IncomingMessage>>>;
  fromBuffer: ReturnType<typeof vi.fn<[IncomingMessage, Buffer], IncomingMessage>>;
} {
  return {
    readBody: vi.fn(async () => body),
    retry: vi.fn(async () => response(200)),
    fromBuffer: vi.fn((upstream: IncomingMessage, next: Buffer) => {
      const synthetic = Readable.from([]) as IncomingMessage;
      synthetic.statusCode = upstream.statusCode;
      synthetic.statusMessage = upstream.statusMessage;
      synthetic.headers = { ...upstream.headers, 'content-length': String(next.length) };
      (synthetic as unknown as { _syntheticBody: Buffer })._syntheticBody = next;
      return synthetic;
    }),
  };
}

function createPluginContext(): PluginContext {
  return {
    config: {
      targetApiUrl: 'https://api.example.com',
      provider: 'test',
      sessionId: 'test-session',
    },
    logger,
  };
}

function createProxyContext(): ProxyContext {
  return {
    requestId: 'test-req',
    sessionId: 'test-session',
    agentName: 'claude',
    method: 'POST',
    url: '/v1/messages',
    headers: {},
    requestBody: null,
    requestStartTime: Date.now(),
    metadata: {},
  };
}

function bodyOf(result: IncomingMessage): Buffer {
  return (result as unknown as { _syntheticBody?: Buffer })._syntheticBody ?? Buffer.alloc(0);
}

describe('versionGateGuidance', () => {
  it('returns null for a body that is not the version gate', () => {
    expect(versionGateGuidance({ body: '{"error":"something else"}', connectManaged: false })).toBeNull();
    expect(versionGateGuidance({ body: '', connectManaged: true })).toBeNull();
  });

  it('names the required version parsed from the detail', () => {
    const guidance = versionGateGuidance({ body: GATE_BODY, connectManaged: false });
    expect(guidance?.requiredVersion).toBe('0.17.2');
    expect(guidance?.install).toBe('standalone');
  });

  it('still guides when the detail names no version', () => {
    const guidance = versionGateGuidance({
      body: 'Unsupported CodeMie CLI version. Please upgrade.',
      connectManaged: false,
    });
    expect(guidance?.requiredVersion).toBeUndefined();
    expect(guidance?.text).toContain('codemie self-update');
  });

  it('connect-managed guidance points at the app, not at npm', () => {
    const guidance = versionGateGuidance({ body: GATE_BODY, connectManaged: true });
    expect(guidance?.install).toBe('connect-managed');
    expect(guidance?.text).toContain('managed by CodeMie Connect');
    expect(guidance?.text).toContain('CodeMie Connect app');
    expect(guidance?.text).toContain('0.17.2 or higher');
    expect(guidance?.text).not.toContain('npm install -g');
  });

  it('standalone guidance keeps the npm hint and adds self-update', () => {
    const guidance = versionGateGuidance({ body: GATE_BODY, connectManaged: false });
    expect(guidance?.text).toContain('npm install -g @codemieai/code');
    expect(guidance?.text).toContain('codemie self-update');
  });

  it('the matchers hold the incident strings', () => {
    expect(VERSION_GATE_DETAIL.test(GATE_BODY)).toBe(true);
    expect(REQUIRED_VERSION.exec(GATE_BODY)?.[1]).toBe('0.17.2');
  });
});

describe('VersionGatePlugin.onUpstreamResponse', () => {
  let plugin: VersionGatePlugin;

  beforeEach(() => {
    vi.clearAllMocks();
    plugin = new VersionGatePlugin();
    vi.mocked(isCodemieConnectInstall).mockResolvedValue(false);
  });

  it('forwards every non-426 response without reading its body', async () => {
    const upstream = response(200);
    const tools = createTools(Buffer.from(GATE_BODY));
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) => interceptor.onUpstreamResponse!(createProxyContext(), upstream, tools));

    expect(result).toBe(upstream);
    expect(tools.readBody).not.toHaveBeenCalled();
  });

  it('passes a 426 of another kind through with its original bytes', async () => {
    const other = Buffer.from('{"error":{"message":"rate limited"}}');
    const tools = createTools(other);
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(result.statusCode).toBe(426);
    expect(bodyOf(result)).toEqual(other);
    expect(writeVersionGateCache).not.toHaveBeenCalled();
  });

  it('keeps status and detail and appends app guidance on a Connect-managed install', async () => {
    vi.mocked(isCodemieConnectInstall).mockResolvedValue(true);
    const tools = createTools(Buffer.from(GATE_BODY));
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(result.statusCode).toBe(426);
    const detail = JSON.parse(bodyOf(result).toString('utf-8')).detail as string;
    expect(detail).toContain(GATE_DETAIL); // the original gateway text survives
    expect(detail).toContain('managed by CodeMie Connect');
    expect(detail).not.toMatch(/npm install -g @codemieai\/code\s*$/); // npm is not the guidance
    expect(writeVersionGateCache).toHaveBeenCalledWith({
      requiredVersion: '0.17.2',
      install: 'connect-managed',
    });
  });

  it('keeps status and detail and appends npm guidance on a standalone install', async () => {
    vi.mocked(isCodemieConnectInstall).mockResolvedValue(false);
    const tools = createTools(Buffer.from(GATE_BODY));
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(result.statusCode).toBe(426);
    const detail = JSON.parse(bodyOf(result).toString('utf-8')).detail as string;
    expect(detail).toContain(GATE_DETAIL);
    expect(detail).toContain('npm install -g @codemieai/code');
    expect(detail).toContain('codemie self-update');
    expect(writeVersionGateCache).toHaveBeenCalledWith({
      requiredVersion: '0.17.2',
      install: 'standalone',
    });
  });

  it('passes a malformed body through untouched', async () => {
    const junk = Buffer.from('not json at all');
    const tools = createTools(junk);
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(bodyOf(result)).toEqual(junk);
    expect(writeVersionGateCache).not.toHaveBeenCalled();
  });

  it('passes a gate body whose detail is not a string through untouched', async () => {
    const withGateText = Buffer.from(JSON.stringify({ detail: { text: GATE_DETAIL } }));
    const tools = createTools(withGateText);
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(bodyOf(result)).toEqual(withGateText);
    expect(writeVersionGateCache).not.toHaveBeenCalled();
  });

  it('annotates a gzip-encoded gate body and drops the encoding', async () => {
    const compressed = gzipSync(Buffer.from(GATE_BODY));
    const tools = createTools(compressed);
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(
          createProxyContext(),
          response(426, { 'content-encoding': 'gzip', 'content-type': 'application/json' }),
          tools
        )
      );

    expect(result.statusCode).toBe(426);
    expect(result.headers['content-encoding']).toBeUndefined();
    const detail = JSON.parse(bodyOf(result).toString('utf-8')).detail as string;
    expect(detail).toContain(GATE_DETAIL);
    expect(detail).toContain('npm install -g @codemieai/code');
  });

  it('passes an undecodable encoding through with its original bytes', async () => {
    const compressed = gzipSync(Buffer.from(GATE_BODY));
    const tools = createTools(compressed);
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(
          createProxyContext(),
          response(426, { 'content-encoding': 'zstd' }),
          tools
        )
      );

    expect(bodyOf(result)).toEqual(compressed);
    expect(result.headers['content-encoding']).toBe('zstd');
  });

  it('forwards the original response when the body cannot be read', async () => {
    const upstream = response(426);
    const tools = createTools(Buffer.from(GATE_BODY));
    tools.readBody = vi.fn(async () => {
      throw new Error('socket closed');
    }) as typeof tools.readBody;
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) => interceptor.onUpstreamResponse!(createProxyContext(), upstream, tools));

    expect(result).toBe(upstream);
  });

  it('still annotates when the cache write fails', async () => {
    vi.mocked(writeVersionGateCache).mockRejectedValue(new Error('read-only home'));
    const tools = createTools(Buffer.from(GATE_BODY));
    const result = await plugin
      .createInterceptor(createPluginContext())
      .then((interceptor) =>
        interceptor.onUpstreamResponse!(createProxyContext(), response(426), tools)
      );

    expect(result.statusCode).toBe(426);
    expect(bodyOf(result).toString('utf-8')).toContain('npm install -g @codemieai/code');
  });
});

describe('VersionGatePlugin registration', () => {
  it('joins the default plugin set, enabled, at priority 90', async () => {
    await import('../index.js');
    const registry = getPluginRegistry();
    const plugin = new VersionGatePlugin();

    expect(registry.getConfig(plugin.id)?.enabled).toBe(true);
    expect(plugin.priority).toBe(90);
    // Response-side: after the session expiry's relabeling (11), before session sync (100).
    expect(plugin.priority).toBeGreaterThan(11);
    expect(plugin.priority).toBeLessThan(100);
  });
});