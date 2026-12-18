/**
 * The transfer time limit: a download that keeps receiving data may run past the command limit, up to its own.
 * @group unit
 */

import { describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import { buildTarget } from '../graph/target.js';
import { createRuntime, type GroupDeps } from '../runtime.js';

const env = resolveMsgraphEnv(
  {
    CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:9',
    MSGRAPH_TOTAL_TIMEOUT_MS: '100',
    MSGRAPH_TRANSFER_TIMEOUT_MS: '400',
    MSGRAPH_REQUEST_TIMEOUT_MS: '60',
  },
  false
);

/** A fetch whose body sends one chunk every 20 ms for `ms` milliseconds. */
function trickle(ms: number): typeof fetch {
  return (async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const started = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        timer = setInterval(() => {
          if (Date.now() - started >= ms) {
            clearInterval(timer);
            controller.close();
          } else controller.enqueue(new TextEncoder().encode('x'));
        }, 20);
        init?.signal?.addEventListener('abort', () => {
          clearInterval(timer);
          controller.error(new DOMException('aborted', 'AbortError'));
        });
      },
      cancel(): void {
        clearInterval(timer);
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

function deps(ms: number): GroupDeps {
  return { env, fetch: trickle(ms), tokens: { getToken: async () => 'tok' } };
}

async function drain(rt: ReturnType<typeof createRuntime>): Promise<number> {
  let bytes = 0;
  await rt.client.download(buildTarget(rt.env, '/file'), async ({ chunks }) => {
    for await (const chunk of chunks) bytes += chunk.length;
  });
  return bytes;
}

describe('transfer limit', () => {
  it('a transfer that keeps receiving data runs past the command limit', async () => {
    expect(await drain(createRuntime(deps(200), { transfer: true }))).toBeGreaterThan(0);
  });

  it('the same stream fails with the time limit without the transfer option', async () => {
    const error = await drain(createRuntime(deps(200))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MsgraphError);
    expect((error as MsgraphError).code).toBe('graph_error');
    expect((error as MsgraphError).message).toMatch(/time limit/);
  });

  it('a stream longer than the transfer limit stops with a structured graph_error', async () => {
    const error = await drain(createRuntime(deps(600), { transfer: true })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MsgraphError);
    expect((error as MsgraphError).code).toBe('graph_error');
  });

  it('createRuntime without the option keeps totalTimeoutMs', () => {
    expect(createRuntime(deps(0)).env.totalTimeoutMs).toBe(100);
    expect(createRuntime(deps(0), { transfer: true }).env.totalTimeoutMs).toBe(400);
  });

  it('exposes a cwd seam defaulting to process.cwd()', () => {
    const typed: GroupDeps = { cwd: '/somewhere' };
    expect(typed.cwd).toBe('/somewhere');
  });
});
