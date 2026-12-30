/**
 * Cost enricher unit tests (dependency-injected — no fs/registry).
 */

import { describe, it, expect, vi } from 'vitest';

// The LiteLLM price file has no estimated rows, so the estimated-row path is exercised by injecting
// one: `claude-sonnet-4-7` resolves to an estimated $3/$15 row; `claude-haiku-9-9` to a confirmed
// (not estimated) $1/$5 row with no cache-read rate, so reads fall back to the input rate (partial);
// every other id uses the real table.
vi.mock('@/utils/pricing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/pricing.js')>();
  const ESTIMATED_ID = 'claude-sonnet-4-7';
  const PARTIAL_ID = 'claude-haiku-9-9';
  const row = actual.buildPriceTable({ [ESTIMATED_ID]: { input: 3e-6, output: 1.5e-5, estimated: true } })[ESTIMATED_ID];
  const partialRow = actual.buildPriceTable({ [PARTIAL_ID]: { input: 1e-6, output: 5e-6 } })[PARTIAL_ID];
  const resolvePrice = (model: string): ReturnType<typeof actual.resolvePrice> =>
    model === ESTIMATED_ID
      ? { price: row, perToken: row.perToken, origin: row.origin, key: ESTIMATED_ID, match: 'exact', estimated: true }
      : model === PARTIAL_ID
        ? { price: partialRow, perToken: partialRow.perToken, origin: partialRow.origin, key: PARTIAL_ID, match: 'exact', estimated: false }
        : actual.resolvePrice(model);
  return { ...actual, resolvePrice, lookupPrice: (model: string) => resolvePrice(model)?.price ?? null };
});

import { existsSync } from 'node:fs';
import { enrichCosts, buildCostSeries, realDeps, type EnricherDeps } from '../cost-enricher.js';
import { MAX_SERIES_POINTS } from '../types.js';
import type { UsageRecord } from '../usage-readers.js';
import { INTERNAL_PARSED_FAMILY } from '../../data-loader.js';

const raw = [{ sessionId: 's1', startEvent: { agentName: 'claude' }, deltas: [] }] as never[];

const baseDeps: EnricherDeps = {
  resolveAgentName: (r) => (r as { startEvent: { agentName: string } }).startEvent.agentName,
  loadAgentSessionFile: async () => '/fake/s1.jsonl',
  parseNative: async () =>
    ({
      sessionId: 's1',
      agentName: 'claude',
      metadata: {},
      messages: [{ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } }],
    }) as never,
};

describe('enrichCosts', () => {
  it('transports actual captured bounds and native estimate provenance without exposing the parsed family', async () => {
    const start = 1_700_000_000_000;
    const captured = { sessionId: 'captured', agentName: 'claude', metadata: {}, messages: [{
      message: { model: 'claude-sonnet-5', usage: { input_tokens: 1_000_000 }, content: 'PRIVATE_CAPTURE_BODY' },
    }] };
    const { index } = await enrichCosts([{
      sessionId: 'captured', agentSessionFile: '/fake/captured.jsonl', deltas: [],
      startEvent: { agentName: 'claude', data: { startTime: start } },
      endEvent: { data: { endTime: start + 9_000, duration: 9_000 } },
      [INTERNAL_PARSED_FAMILY]: { parsed: captured, capturedAt: start + 10_000 },
    }] as never[], { ...baseDeps, parseNative: async () => { throw new Error('must reuse captured family'); } });
    expect(index.get('captured')).toMatchObject({ capturedAt: start + 10_000, observedStart: start, observedEnd: start + 9_000,
      costSource: 'native-estimate', costBasis: 'standard-api-tokens', dispatchesComplete: true, costUSD: 2 });
    expect(JSON.stringify(index.get('captured'))).not.toContain('PRIVATE_CAPTURE_BODY');
  });

  it('populates observedEnd from a real endEvent even without an internal capture', async () => {
    const start = 1_700_000_000_000;
    const { index } = await enrichCosts([{
      sessionId: 's1', deltas: [],
      startEvent: { agentName: 'claude', data: { startTime: start } },
      endEvent: { data: { endTime: start + 9_000 } },
    }] as never[], baseDeps);
    expect(index.get('s1')!.observedEnd).toBe(start + 9_000);
  });

  it('labels repriced SDK usage as an estimate without manufacturing a capture time', async () => {
    const { index } = await enrichCosts(raw, { ...baseDeps, parseNative: async () => ({
      sessionId: 's1', agentName: 'claude-desktop', metadata: {}, messages: [{ type: 'result', modelUsage: { 'claude-sonnet-5': { inputTokens: 1_000_000 } } }],
    }) as never });
    expect(index.get('s1')).toMatchObject({ costUSD: 2, costSource: 'native-estimate', costBasis: 'standard-api-tokens' });
    expect(index.get('s1')!.capturedAt).toBeUndefined();
  });

  it('prices a multi-turn Cowork rollup once, at the regional and 1-hour cache-write rates', async () => {
    const turn = (id: string) => ({
      type: 'assistant', requestId: `req-${id}`,
      message: { id, model: 'claude-sonnet-5-5', 'x-litellm-model-name': 'bedrock/eu.anthropic.claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 } },
    });
    const result = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number, cacheWrites: number) => ({
      type: 'result',
      modelUsage: { 'claude-sonnet-5-5': {
        inputTokens, outputTokens, cacheReadInputTokens,
        cacheCreationInputTokens: cacheWrites, cacheCreationEphemeral1hInputTokens: cacheWrites,
      } },
    });
    const { index } = await enrichCosts([{ sessionId: 's1', startEvent: { agentName: 'claude-desktop' }, deltas: [] }] as never[], {
      ...baseDeps,
      parseNative: async () => ({
        sessionId: 's1', agentName: 'claude-desktop', metadata: {},
        messages: [turn('m1'), result(3519, 140, 53_198, 18_784), turn('m2'), result(3527, 408, 167_050, 19_349)],
      }) as never,
    });
    const c = index.get('s1')!;
    expect(c.costUSD).toBeCloseTo(0.1157585, 7);
    expect(c.tokens).toMatchObject({ input: 3527, output: 408, cacheRead: 167_050, cacheCreation: 19_349 });
    expect(c.perModel.map((row) => row.model)).toEqual(['claude-sonnet-5-5']);
    expect(c.costSeries).toBeUndefined();
  });

  it('prices an internal captured family without reparsing its native log', async () => {
    const captured = ({
      sessionId: 'captured', agentName: 'claude', metadata: {},
      messages: [{ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } }],
    }) as never;
    const capturedRaw = [{
      sessionId: 'captured', agentSessionFile: '/fake/captured.jsonl', startEvent: { agentName: 'claude' }, deltas: [],
      [INTERNAL_PARSED_FAMILY]: { parsed: captured, capturedAt: 1234 },
    }] as never[];

    const { index } = await enrichCosts(capturedRaw, {
      ...baseDeps,
      parseNative: async () => { throw new Error('captured transcript was parsed again'); },
    });

    expect(index.get('captured')?.tokens.input).toBe(1_000_000);
  });

  it('prices a session from its native log', async () => {
    const { index, summary } = await enrichCosts(raw, baseDeps);
    const c = index.get('s1')!;
    expect(c.priced).toBe(true);
    expect(c.costUSD).toBeCloseTo(3, 6); // 1M input @ $3/1M sonnet-4-5
    expect(c.tokens.input).toBe(1_000_000);
    expect(summary.pricedSessions).toBe(1);
    expect(summary.totalCostUSD).toBeCloseTo(3, 6);
  });

  it('marks a session unpriced when the native log is missing', async () => {
    const { index, summary } = await enrichCosts(raw, { ...baseDeps, loadAgentSessionFile: async () => null });
    expect(index.get('s1')!.priced).toBe(false);
    expect(summary.pricedSessions).toBe(0);
  });

  it('records hadLog per session (located native log vs not) for coverage', async () => {
    const mixed = [
      { sessionId: 's1', startEvent: { agentName: 'claude' }, deltas: [] },
      { sessionId: 's3', startEvent: { agentName: 'codex' }, deltas: [] }, // no native log
    ] as never[];
    const deps: EnricherDeps = {
      resolveAgentName: (r) => (r as { startEvent: { agentName: string } }).startEvent.agentName,
      loadAgentSessionFile: async (r) =>
        (r as { sessionId: string }).sessionId === 's3' ? null : '/fake/log.jsonl',
      parseNative: async (agentName) =>
        agentName === 'codex'
          ? null
          : ({
              sessionId: 'x',
              agentName,
              metadata: {},
              messages: [{ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 0 } } }],
            } as never),
    };
    const { index } = await enrichCosts(mixed, deps);
    expect(index.get('s1')).toMatchObject({ priced: true, hadLog: true });
    expect(index.get('s3')).toMatchObject({ priced: false, hadLog: false });
  });

  it('surfaces the resolved log path on SessionCost, including the correlation-file fallback', async () => {
    // loadAgentSessionFile resolves via the correlation-metadata fallback (no raw.agentSessionFile),
    // so SessionCost.agentSessionFile must reflect the SAME path the cost logic actually used —
    // never leaving hadLog=true paired with an undefined agentSessionFile (report/app.js:1169
    // renders "File: Not available" from the absence of this field).
    const { index } = await enrichCosts(raw, { ...baseDeps, loadAgentSessionFile: async () => '/home/.codemie/sessions/s1-fallback.jsonl' });
    const c = index.get('s1')!;
    expect(c.hadLog).toBe(true);
    expect(c.agentSessionFile).toBe('/home/.codemie/sessions/s1-fallback.jsonl');
  });

  it('omits agentSessionFile when no native log was located', async () => {
    const { index } = await enrichCosts(raw, { ...baseDeps, loadAgentSessionFile: async () => null });
    expect(index.get('s1')!.hadLog).toBe(false);
    expect(index.get('s1')!.agentSessionFile).toBeUndefined();
  });

  it('prices a codex session from token_count events', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const lines = readFileSync(join(process.cwd(), 'tests/integration/session/fixtures/codex/turn-1.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const deps: EnricherDeps = {
      ...baseDeps,
      resolveAgentName: () => 'codex',
      parseNative: async () =>
        ({ sessionId: 's1', agentName: 'codex', metadata: { model: 'o4-mini' }, messages: lines, metrics: {} } as never),
    };
    const { index, summary } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    expect(c.priced).toBe(true);
    expect(c.tokens.total).toBe(1036);
    expect(c.costUSD).toBeGreaterThan(0);
    expect(summary.pricedSessions).toBe(1);
  });

  it('folds codex sub-agent usage into the session total exactly once', async () => {
    // Parent transcript: one token_count turn (per-turn records → parent total 1036). Linked
    // sub-agent rollout: its own token_count total of 500. The session total must be 1036 + 500 —
    // the child counted ONCE: neither dropped (the original undercount) nor double-counted.
    const tokenCount = (input: number, output: number, total: number) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: total },
          last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: total },
        },
      },
    });
    const parent = {
      sessionId: 's1',
      agentName: 'codex',
      metadata: { model: 'o4-mini' },
      messages: [
        { timestamp: '2026-06-08T10:00:00Z', type: 'turn_context', payload: { model: 'o4-mini' } },
        { timestamp: '2026-06-08T10:00:01Z', ...tokenCount(1000, 36, 1036) },
      ],
      subagents: [{ agentId: 'child', filePath: '/child.jsonl', messages: [tokenCount(500, 0, 500)] }],
      metrics: {},
    };
    const deps: EnricherDeps = {
      ...baseDeps,
      resolveAgentName: () => 'codex',
      parseNative: async () => parent as never,
    };
    const { index, summary } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    expect(c.tokens.total).toBe(1536); // 1036 parent + 500 sub-agent, counted once
    expect(c.tokens.input).toBe(1500); // 1000 parent + 500 sub-agent
    expect(c.priced).toBe(true);
    expect(summary.pricedSessions).toBe(1);
  });

  it('marks a parsed codex session unpriced when token_count has no usage data', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      resolveAgentName: () => 'codex',
      parseNative: async () =>
        ({ sessionId: 's1', agentName: 'codex', metadata: {}, messages: [{ type: 'event_msg', payload: { type: 'user_message', message: 'hi' } }], metrics: {} } as never),
    };
    const { index, summary } = await enrichCosts(raw, deps);
    expect(index.get('s1')!.hadLog).toBe(true);
    expect(index.get('s1')!.priced).toBe(false);
    expect(index.get('s1')!.costUSD).toBe(0);
    expect(summary.pricedSessions).toBe(0);
  });

  it('prices codemie-codex sessions with the codex usage reader', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const lines = readFileSync(join(process.cwd(), 'tests/integration/session/fixtures/codex/turn-1.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const deps: EnricherDeps = {
      ...baseDeps,
      resolveAgentName: () => 'codemie-codex',
      parseNative: async () =>
        ({ sessionId: 's1', agentName: 'codemie-codex', metadata: { model: 'o4-mini' }, messages: lines, metrics: {} } as never),
    };
    const { index } = await enrichCosts(raw, deps);
    expect(index.get('s1')!.priced).toBe(true);
    expect(index.get('s1')!.costUSD).toBeGreaterThan(0);
  });

  it('dedupes the same API response across resumed sessions (counts once, earliest owns it)', async () => {
    // sessionB resumes sessionA and replays A's assistant response (same message.id + requestId).
    const shared = { type: 'assistant', requestId: 'req-1', message: { id: 'msg-1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } };
    const uniqueB = { type: 'assistant', requestId: 'req-2', message: { id: 'msg-2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } } };
    const raws = [
      { sessionId: 'A', startEvent: { agentName: 'claude', data: { startTime: 1000 } }, deltas: [] },
      { sessionId: 'B', startEvent: { agentName: 'claude', data: { startTime: 2000 } }, deltas: [] },
    ] as never[];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/log.jsonl',
      parseNative: async (_agent, _file, sid) =>
        ({
          sessionId: sid,
          agentName: 'claude',
          metadata: {},
          messages: sid === 'A' ? [shared] : [shared, uniqueB],
        }) as never,
    };
    const { index, summary } = await enrichCosts(raws, deps);
    expect(index.get('A')!.costUSD).toBeCloseTo(3, 6); // earliest owns the shared 1M input @ $3/1M
    expect(index.get('B')!.costUSD).toBeCloseTo(1.5, 6); // shared deduped; only B's unique 0.5M counts
    expect(summary.totalCostUSD).toBeCloseTo(4.5, 6); // each unique response counted once (not 7.5)
  });

  it('breaks out cache-read cost per session', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1', agentName: 'claude', metadata: {},
          messages: [{ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 } } }],
        }) as never,
    };
    const { index } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    expect(c.cacheReadCostUSD).toBeGreaterThan(0);
    // only cache reads present, so cache-read cost == total cost
    expect(c.cacheReadCostUSD).toBeCloseTo(c.costUSD, 6);
  });

  it('cacheReadCostUSD is 0 for an unpriced session', async () => {
    const { index } = await enrichCosts(raw, { ...baseDeps, loadAgentSessionFile: async () => null });
    expect(index.get('s1')!.cacheReadCostUSD).toBe(0);
  });

  it('records unpriced models without throwing', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1',
          agentName: 'claude',
          metadata: {},
          messages: [{ message: { model: 'no-such-model-xyz', usage: { input_tokens: 10, output_tokens: 5 } } }],
        }) as never,
    };
    const { index, summary } = await enrichCosts(raw, deps);
    expect(index.get('s1')!.priced).toBe(true);
    expect(index.get('s1')!.costUSD).toBe(0);
    expect(summary.unpricedModels).toContain('no-such-model-xyz');
  });

  it('flags a tier-estimate priced model as estimated on both the per-model line and the summary, and leaves an unknown model unpriced', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1',
          agentName: 'claude',
          metadata: {},
          messages: [
            { message: { model: 'claude-sonnet-4-7', usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
            { message: { model: 'gpt-5.9', usage: { input_tokens: 10, output_tokens: 5 } } },
          ],
        }) as never,
    };
    const { index, summary } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    const estimatedLine = c.perModel.find((m) => m.model === 'claude-sonnet-4-7')!;
    expect(estimatedLine.estimated).toBe(true);
    expect(estimatedLine.costUSD).toBeCloseTo(3, 6); // 1M input @ $3/1M (tier-estimate row)
    const unknownLine = c.perModel.find((m) => m.model === 'gpt-5.9')!;
    expect(unknownLine.unpriced).toBe(true);
    expect(unknownLine.estimated).toBeFalsy();
    expect(summary.estimatedModels).toContain('claude-sonnet-4-7');
    expect(summary.unpricedModels).toContain('gpt-5.9');
  });

  it('flags a model priced through a fallback rate as partial, and a fully priced one not', async () => {
    // The injected claude-sonnet-4-7 row has no cache_read rate: reads fall back to the input rate.
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1',
          agentName: 'claude',
          metadata: {},
          messages: [
            { message: { id: 'm1', model: 'claude-sonnet-4-7', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 } } },
            { message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000, output_tokens: 5, cache_read_input_tokens: 1_000 } } },
          ],
        }) as never,
    };
    const { index } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    const partialLine = c.perModel.find((m) => m.model === 'claude-sonnet-4-7')!;
    expect(partialLine.partial).toBe(true);
    expect(partialLine.unpriced).toBe(false);
    expect(partialLine.costUSD).toBeCloseTo(6, 6); // 1M input + 1M cache reads, both @ $3/1M
    expect(c.perModel.find((m) => m.model === 'claude-sonnet-4-5')!.partial).toBeFalsy();
  });

  it('reports a model priced through a fallback rate as an estimate in the summary and on its line, a fully priced one not', async () => {
    // claude-haiku-9-9 is a confirmed row (not estimated) with no cache-read rate: the report adds a
    // fallback charge to its total, so the banner (estimatedModels) and the line must say it is an estimate.
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1',
          agentName: 'claude',
          metadata: {},
          messages: [
            { message: { id: 'm1', model: 'claude-haiku-9-9', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 } } },
            { message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000, output_tokens: 5, cache_read_input_tokens: 1_000 } } },
          ],
        }) as never,
    };
    const { index, summary } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    const partialLine = c.perModel.find((m) => m.model === 'claude-haiku-9-9')!;
    expect(partialLine.partial).toBe(true);
    expect(partialLine.estimated).toBe(true);
    expect(partialLine.costUSD).toBeCloseTo(2, 6); // 1M input + 1M cache reads, both @ $1/1M
    expect(summary.estimatedModels).toContain('claude-haiku-9-9');
    const exactLine = c.perModel.find((m) => m.model === 'claude-sonnet-4-5')!;
    expect(exactLine.estimated).toBeFalsy();
    expect(summary.estimatedModels).not.toContain('claude-sonnet-4-5');
  });

  describe('Ollama local models', () => {
    const ollamaParsed = (model: string) => async () =>
      ({
        sessionId: 's1', agentName: 'claude', metadata: {},
        messages: [{ message: { model, usage: { input_tokens: 1_000, output_tokens: 50 } } }],
      }) as never;
    const ollamaRaw = (provider: string | undefined) =>
      [{ sessionId: 's1', startEvent: { agentName: 'claude', data: provider ? { provider } : {} }, deltas: [] }] as never[];

    it('prices a non-cloud model on the ollama provider at $0 as local, not unpriced, and counts it priced', async () => {
      const { index, summary } = await enrichCosts(ollamaRaw('ollama'), { ...baseDeps, parseNative: ollamaParsed('gpt-oss:120b') });
      const c = index.get('s1')!;
      expect(c.priced).toBe(true);
      expect(c.costUSD).toBe(0);
      expect(c.perModel[0]).toMatchObject({ model: 'gpt-oss:120b', unpriced: false, local: true, costUSD: 0 });
      expect(summary.localModels).toEqual(['gpt-oss:120b']);
      expect(summary.unpricedModels).toEqual([]);
      expect(summary.pricedSessions).toBe(1);
    });

    it('keeps an Ollama cloud tag unpriced', async () => {
      const { index, summary } = await enrichCosts(ollamaRaw('ollama'), { ...baseDeps, parseNative: ollamaParsed('gpt-oss:120b-cloud') });
      expect(index.get('s1')!.perModel[0].local).toBeUndefined();
      expect(summary.unpricedModels).toEqual(['gpt-oss:120b-cloud']);
      expect(summary.localModels).toEqual([]);
    });

    it('keeps an Ollama-style tag unpriced when the provider is not ollama', async () => {
      const { summary } = await enrichCosts(ollamaRaw(undefined), { ...baseDeps, parseNative: ollamaParsed('gpt-oss:120b') });
      expect(summary.unpricedModels).toEqual(['gpt-oss:120b']);
      expect(summary.localModels).toEqual([]);
    });
  });

  it('costSeries endpoint equals the session total (same records, same pricing)', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1', agentName: 'claude', metadata: {},
          messages: [
            { timestamp: '2026-06-08T10:00:00Z', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
            { timestamp: '2026-06-08T10:05:00Z', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } } },
          ],
        }) as never,
    };
    const { index } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    expect(c.costSeries).toBeDefined();
    const last = c.costSeries![c.costSeries!.length - 1];
    expect(last.cost).toBeCloseTo(c.costUSD, 6); // float: per-record sum vs single multiply
    expect(last.tokens).toBe(c.tokens.total); // integer token sums are exact
    expect(c.costSeries![0].t).toBe(Date.parse('2026-06-08T10:00:00Z')); // real time axis when all records timed
  });

  it('omits costSeries for a single-record session (< 2 points)', async () => {
    const { index } = await enrichCosts(raw, baseDeps); // baseDeps = exactly one usage message
    expect(index.get('s1')!.costSeries).toBeUndefined();
  });

  it('folds sub-agent usage into the session total; series endpoint equals it', async () => {
    const deps: EnricherDeps = {
      ...baseDeps,
      parseNative: async () =>
        ({
          sessionId: 's1', agentName: 'claude', metadata: {},
          messages: [
            { timestamp: '2026-06-08T10:00:00Z', requestId: 'r1', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
            { timestamp: '2026-06-08T10:06:00Z', requestId: 'r2', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } } },
          ],
          subagents: [{
            agentId: 'a1', filePath: '/fake/s1/subagents/agent-a1.jsonl',
            messages: [
              { timestamp: '2026-06-08T10:03:00Z', requestId: 'r3', message: { id: 'sub1', model: 'claude-sonnet-4-5', usage: { input_tokens: 2_000_000, output_tokens: 0 } } },
            ],
          }],
        }) as never,
    };
    const { index } = await enrichCosts(raw, deps);
    const c = index.get('s1')!;
    expect(c.tokens.input).toBe(3_500_000); // 1.5M main + 2M sub-agent
    expect(c.costUSD).toBeCloseTo(10.5, 6); // 3.5M input @ $3/1M sonnet-4-5
    const series = c.costSeries!;
    expect(series[series.length - 1].cost).toBeCloseTo(c.costUSD, 6); // endpoint invariant
    expect(series[series.length - 1].tokens).toBe(c.tokens.total);
    const axis = series.map((p) => p.t);
    expect([...axis].sort((a, b) => a - b)).toEqual(axis); // sub-agent record interleaved in time order
  });

  it('sub-agent records join the cross-session dedup (replayed response counted once)', async () => {
    const shared = { timestamp: '2026-06-08T10:00:00Z', requestId: 'req-1', message: { id: 'msg-1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } };
    const raws = [
      { sessionId: 'A', startEvent: { agentName: 'claude', data: { startTime: 1000 } }, deltas: [] },
      { sessionId: 'B', startEvent: { agentName: 'claude', data: { startTime: 2000 } }, deltas: [] },
    ] as never[];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/log.jsonl',
      parseNative: async (_agent, _file, sid) =>
        sid === 'A'
          ? ({
              sessionId: 'A', agentName: 'claude', metadata: {}, messages: [],
              subagents: [{ agentId: 'a1', filePath: '/fake/agent-a1.jsonl', messages: [shared] }],
            } as never)
          : ({ sessionId: 'B', agentName: 'claude', metadata: {}, messages: [shared] } as never),
    };
    const { index, summary } = await enrichCosts(raws, deps);
    expect(index.get('A')!.costUSD).toBeCloseTo(3, 6); // earliest session owns it — via its sub-agent
    expect(index.get('B')!.costUSD).toBe(0); // replay deduped
    expect(summary.totalCostUSD).toBeCloseTo(3, 6);
  });

  it('CR-001: an earlier session that crashed (no endEvent) does not swallow a later, cleanly-closed session sharing its file', async () => {
    const base = 1_780_000_000_000;
    // Session A crashed/was killed — it never emits an endEvent. Session B resumed later
    // (e.g. after the crash) and completed normally, so it DOES have a real endEvent.
    const sessionA = {
      sessionId: 'A',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      deltas: [],
    };
    const sessionB = {
      sessionId: 'B',
      startEvent: { agentName: 'claude', data: { startTime: base + 120_000 } },
      endEvent: { data: { endTime: base + 180_000 } },
      deltas: [],
    };
    const turnA = {
      timestamp: new Date(base + 10_000).toISOString(),
      requestId: 'req-A',
      message: { id: 'msg-A', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    };
    // These two turns are chronologically B's own (after B's startTime) and physically live
    // in the one shared (resumed) log file, same as A's turn above.
    const turnB1 = {
      timestamp: new Date(base + 130_000).toISOString(),
      requestId: 'req-B1',
      message: { id: 'msg-B1', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const turnB2 = {
      timestamp: new Date(base + 140_000).toISOString(),
      requestId: 'req-B2',
      message: { id: 'msg-B2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const fullSharedFile = [turnA, turnB1, turnB2];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/crashed-then-resumed.jsonl', // same path for both
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: fullSharedFile }) as never,
    };
    const { index, summary } = await enrichCosts([sessionA, sessionB] as never[], deps);
    // Without the fix, A (processed first, unbounded since it has no observedEnd) greedily
    // takes all 3 unseen records, leaving B with $0 — this PR's own headline bug, shifted to
    // the open/crashed-earlier-sibling case.
    expect(index.get('A')!.tokens.total).toBe(1_000_000);
    expect(index.get('A')!.costUSD).toBeCloseTo(3, 6);
    expect(index.get('B')!.tokens.total).toBe(1_000_000);
    expect(index.get('B')!.costUSD).toBeCloseTo(3, 6);
    expect(summary.totalCostUSD).toBeCloseTo(6, 6);
  });

  it('KNOWN GAP (review, EPMCDME-15316): two consecutive OPEN sessions sharing a file still let the earlier one swallow the later one\'s turns', async () => {
    // Pins current behavior rather than asserting it's correct: computeDedupWindowEnd only
    // bounds an open/crashed session when its immediate next sibling HAS its own observedEnd
    // (a confirmed end) — by design, two sessions that are BOTH still open (e.g. a resume while
    // the earlier process is still alive, or crashed without ever emitting an endEvent) is left
    // genuinely ambiguous and the window stays unbounded, preserving the pre-existing
    // earliest-wins dedup semantics for that case. If this is ever tightened, this test's
    // expectations change along with it.
    const base = 1_780_000_000_000;
    const sessionA = {
      sessionId: 'A',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      deltas: [], // no endEvent — still open/crashed
    };
    const sessionB = {
      sessionId: 'B',
      startEvent: { agentName: 'claude', data: { startTime: base + 120_000 } },
      deltas: [], // no endEvent either — also still open/crashed
    };
    const turnA = {
      timestamp: new Date(base + 10_000).toISOString(),
      requestId: 'req-A',
      message: { id: 'msg-A', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    };
    // Chronologically B's own turns (after B's startTime), physically in the same shared file.
    const turnB1 = {
      timestamp: new Date(base + 130_000).toISOString(),
      requestId: 'req-B1',
      message: { id: 'msg-B1', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const turnB2 = {
      timestamp: new Date(base + 140_000).toISOString(),
      requestId: 'req-B2',
      message: { id: 'msg-B2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const fullSharedFile = [turnA, turnB1, turnB2];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/both-open-shared.jsonl',
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: fullSharedFile }) as never,
    };
    const { index, summary } = await enrichCosts([sessionA, sessionB] as never[], deps);
    // A (processed first, ascending startTime, no bound since B is also open) claims all 3
    // unseen records; B — also unbounded, but dedup already consumed every record — gets $0.
    expect(index.get('A')!.tokens.total).toBe(2_000_000);
    expect(index.get('B')!.tokens.total).toBe(0);
    expect(summary.totalCostUSD).toBeCloseTo(index.get('A')!.costUSD, 6);
  });

  it('CR-002: an SDK modelUsage rollup is not trusted for a session sharing its native log file (would double-count)', async () => {
    const base = 1_780_000_000_000;
    const sessionA = {
      sessionId: 'A',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      endEvent: { data: { endTime: base + 30_000 } },
      deltas: [],
    };
    const sessionB = {
      sessionId: 'B',
      startEvent: { agentName: 'claude', data: { startTime: base + 60_000 } },
      endEvent: { data: { endTime: base + 90_000 } },
      deltas: [],
    };
    // Each headless/SDK run appended its own authoritative `result` rollup to the ONE shared
    // transcript file — `parsed.messages` is identical (the whole file) for both sessions.
    const resultA = { type: 'result', modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1_000_000, outputTokens: 0 } } };
    const resultB = { type: 'result', modelUsage: { 'claude-sonnet-4-5': { inputTokens: 2_000_000, outputTokens: 0 } } };
    const fullSharedFile = [resultA, resultB];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/shared-sdk-rollups.jsonl',
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: fullSharedFile }) as never,
    };
    const { index } = await enrichCosts([sessionA, sessionB] as never[], deps);
    // Without the fix, both A and B would call readClaudeSdkResult() on the SAME whole-file
    // `parsed` and each report the COMBINED total (3M tokens each) instead of their own slice.
    // With no per-message records to dedup/window in this fixture, the safe behavior is to
    // treat an unprotectable shared-file rollup as "no usage" (0) rather than double-count it.
    expect(index.get('A')!.tokens.total).toBe(0);
    expect(index.get('B')!.tokens.total).toBe(0);
  });

  it('bounds each session to its own observedEnd so a later session keeps its own turns in a shared log (EPMCDME-15316 Root Cause A)', async () => {
    const base = 1_780_000_000_000;
    const sessionA = {
      sessionId: 'A',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      endEvent: { data: { endTime: base + 60_000 } },
      deltas: [],
    };
    const sessionB = {
      sessionId: 'B',
      startEvent: { agentName: 'claude', data: { startTime: base + 120_000 } },
      deltas: [],
    };
    // One turn made during session A's own window, two turns made during session B's own
    // window — all three physically live in the one shared (resumed/continued) log file.
    const turnA = {
      timestamp: new Date(base + 10_000).toISOString(),
      requestId: 'req-A',
      message: { id: 'msg-A', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    };
    const turnB1 = {
      timestamp: new Date(base + 130_000).toISOString(),
      requestId: 'req-B1',
      message: { id: 'msg-B1', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const turnB2 = {
      timestamp: new Date(base + 140_000).toISOString(),
      requestId: 'req-B2',
      message: { id: 'msg-B2', model: 'claude-sonnet-4-5', usage: { input_tokens: 500_000, output_tokens: 0 } },
    };
    const fullSharedFile = [turnA, turnB1, turnB2];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/shared-resumed.jsonl', // same path for both sessions
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: fullSharedFile }) as never,
    };
    const { index, summary } = await enrichCosts([sessionA, sessionB] as never[], deps);
    // B genuinely has 2 turns (1M tokens) inside its own time window, independent of A.
    expect(index.get('B')!.tokens.total).toBe(1_000_000);
    expect(index.get('B')!.costUSD).toBeCloseTo(3, 6);
    expect(index.get('A')!.tokens.total).toBe(1_000_000);
    expect(summary.totalCostUSD).toBeCloseTo(6, 6); // total is preserved either way
  });

  it('bounds a middle session in a three-session shared-file chain, not just a two-session open tail', async () => {
    const base = 1_780_000_000_000;
    // Session 1 ends before session 2 starts; session 2 ends before session 3 starts;
    // session 3 is open (no endEvent) — all three share one appended log file.
    const session1 = {
      sessionId: '1',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      endEvent: { data: { endTime: base + 30_000 } },
      deltas: [],
    };
    const session2 = {
      sessionId: '2',
      startEvent: { agentName: 'claude', data: { startTime: base + 60_000 } },
      endEvent: { data: { endTime: base + 90_000 } },
      deltas: [],
    };
    const session3 = {
      sessionId: '3',
      startEvent: { agentName: 'claude', data: { startTime: base + 120_000 } },
      deltas: [],
    };
    // One uniquely-keyed real turn inside each session's own window.
    const turn1 = {
      timestamp: new Date(base + 10_000).toISOString(),
      requestId: 'req-1',
      message: { id: 'msg-1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    };
    const turn2 = {
      timestamp: new Date(base + 70_000).toISOString(),
      requestId: 'req-2',
      message: { id: 'msg-2', model: 'claude-sonnet-4-5', usage: { input_tokens: 2_000_000, output_tokens: 0 } },
    };
    const turn3 = {
      timestamp: new Date(base + 130_000).toISOString(),
      requestId: 'req-3',
      message: { id: 'msg-3', model: 'claude-sonnet-4-5', usage: { input_tokens: 4_000_000, output_tokens: 0 } },
    };
    const fullSharedFile = [turn1, turn2, turn3];
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/three-way-shared.jsonl', // same path for all three
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: fullSharedFile }) as never,
    };
    const { index, summary } = await enrichCosts([session1, session2, session3] as never[], deps);
    expect(index.get('1')!.tokens.total).toBe(1_000_000);
    expect(index.get('1')!.costUSD).toBeCloseTo(3, 6);
    expect(index.get('2')!.tokens.total).toBe(2_000_000);
    expect(index.get('2')!.costUSD).toBeCloseTo(6, 6);
    expect(index.get('3')!.tokens.total).toBe(4_000_000);
    expect(index.get('3')!.costUSD).toBeCloseTo(12, 6);
    expect(summary.totalCostUSD).toBeCloseTo(21, 6);
  });

  it('keeps a session\'s own final turn when its ts exactly equals its own observedEnd (CR-002)', async () => {
    const base = 1_780_000_000_000;
    // observedEnd is this session's own endEvent.endTime, which — for a real native-loader
    // capture — equals the max ts across the session's own messages. The session's final
    // turn below is built to land exactly on that boundary.
    const session = {
      sessionId: 'solo',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      endEvent: { data: { endTime: base + 20_000 } },
      deltas: [],
    };
    const firstTurn = {
      timestamp: new Date(base + 10_000).toISOString(),
      requestId: 'req-first',
      message: { id: 'msg-first', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    };
    const finalTurn = {
      timestamp: new Date(base + 20_000).toISOString(), // ts === observedEnd exactly
      requestId: 'req-final',
      message: { id: 'msg-final', model: 'claude-sonnet-4-5', usage: { input_tokens: 2_000_000, output_tokens: 0 } },
    };
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/solo.jsonl',
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: [firstTurn, finalTurn] }) as never,
    };
    const { index } = await enrichCosts([session] as never[], deps);
    expect(index.get('solo')!.tokens.total).toBe(3_000_000); // both turns counted, including the boundary one
    expect(index.get('solo')!.costUSD).toBeCloseTo(9, 6);
  });

  it('reports an upper-bound observedEnd (display only) for an open session sharing a file', async () => {
    const base = 1_780_000_000_000;
    const sessionEarlier = {
      sessionId: 'earlier',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      deltas: [],
    };
    const sessionLater = {
      sessionId: 'later',
      startEvent: { agentName: 'claude', data: { startTime: base + 60_000 } },
      deltas: [],
    };
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/open-shared.jsonl', // same path for both — neither has endEvent
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: [] }) as never,
    };
    const { index } = await enrichCosts([sessionEarlier, sessionLater] as never[], deps);
    expect(index.get('earlier')!.observedEnd).toBe(base + 60_000); // next sibling's startTime
    expect(index.get('earlier')!.observedEndEstimated).toBe(true);
    expect(index.get('later')!.observedEnd).toBeTypeOf('number');
    expect(index.get('later')!.observedEnd!).toBeGreaterThanOrEqual(base + 60_000); // >= own startTime
    expect(index.get('later')!.observedEndEstimated).toBe(true);
  });

  it('does not mark a session\'s own confirmed observedEnd as estimated (PR #655 review)', async () => {
    const base = 1_780_000_000_000;
    const session = {
      sessionId: 'closed',
      startEvent: { agentName: 'claude', data: { startTime: base } },
      endEvent: { data: { endTime: base + 30_000 } },
      deltas: [],
    };
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/solo-closed.jsonl',
      parseNative: async (_agent, _file, sessionId) =>
        ({ sessionId, agentName: 'claude', metadata: {}, messages: [] }) as never,
    };
    const { index } = await enrichCosts([session] as never[], deps);
    expect(index.get('closed')!.observedEnd).toBe(base + 30_000);
    expect(index.get('closed')!.observedEndEstimated).toBeUndefined();
  });
});

describe('enrichCosts — copilot run windows', () => {
  const copilotRun = (sessionId: string, startTime?: number) =>
    ({ sessionId, startEvent: { agentName: 'copilot-cli', data: { startTime } }, deltas: [] });

  function recordingDeps(windows: Array<{ sessionId: string; run?: unknown }>): EnricherDeps {
    return {
      ...baseDeps,
      loadAgentSessionFile: async () => '/copilot/session-state/shared/events.jsonl',
      parseNative: async (_agentName, _filePath, sessionId, run) => {
        windows.push({ sessionId, run });
        return null;
      },
      // The later run over the same transcript exists on disk but is not in the loaded set
      nextRecordStarts: async (sessionIds) => new Map(sessionIds.map((id) => [id, id === 'earlier' ? 5_000 : undefined])),
    };
  }

  it('a run whose later sibling the report filtered out is bounded by the next record on disk', async () => {
    const windows: Array<{ sessionId: string; run?: unknown }> = [];

    await enrichCosts([copilotRun('earlier', 1_000)] as never[], recordingDeps(windows));

    expect(windows).toEqual([{ sessionId: 'earlier', run: { startTime: 1_000, upperBound: 5_000 } }]);
  });

  it('runs with no loaded sibling resolve their disk bounds in one batch call naming every run', async () => {
    const windows: Array<{ sessionId: string; run?: unknown }> = [];
    const batches: string[][] = [];
    const deps: EnricherDeps = {
      ...recordingDeps(windows),
      // Each run over its own native session, so neither is the other's sibling
      loadAgentSessionFile: async (r) => `/copilot/session-state/${(r as { sessionId: string }).sessionId}/events.jsonl`,
      nextRecordStarts: async (sessionIds) => {
        batches.push(sessionIds);
        return new Map([['first', 7_000]]);
      },
    };

    await enrichCosts([copilotRun('first', 1_000), copilotRun('second', 2_000)] as never[], deps);

    expect(batches.map((ids) => [...ids].sort())).toEqual([['first', 'second']]);
    expect(windows).toContainEqual({ sessionId: 'first', run: { startTime: 1_000, upperBound: 7_000 } });
    expect(windows).toContainEqual({ sessionId: 'second', run: { startTime: 2_000, upperBound: undefined } });
  });

  it('a run is bounded by a filtered-out record on disk that starts before its loaded sibling', async () => {
    const windows: Array<{ sessionId: string; run?: unknown }> = [];
    const batches: string[][] = [];
    const deps: EnricherDeps = {
      ...recordingDeps(windows),
      // X starts at 2_000 over the same log, between A and C, but the report filtered it out
      nextRecordStarts: async (sessionIds) => {
        batches.push(sessionIds);
        return new Map([['A', 2_000], ['C', undefined]]);
      },
    };

    await enrichCosts([copilotRun('A', 1_000), copilotRun('C', 3_000)] as never[], deps);

    expect(batches.map((ids) => [...ids].sort())).toEqual([['A', 'C']]);
    expect(windows).toContainEqual({ sessionId: 'A', run: { startTime: 1_000, upperBound: 2_000 } });
    expect(windows).toContainEqual({ sessionId: 'C', run: { startTime: 3_000, upperBound: undefined } });
  });

  it('deps without nextRecordStarts parse a run with no loaded sibling with no upper bound', async () => {
    const windows: Array<{ sessionId: string; run?: unknown }> = [];
    const { nextRecordStarts: _omitted, ...deps } = recordingDeps(windows);

    await enrichCosts([copilotRun('earlier', 1_000)] as never[], deps);

    expect(windows).toEqual([{ sessionId: 'earlier', run: { startTime: 1_000, upperBound: undefined } }]);
  });

  it('a run with no start time is not parsed over a window and stays unpriced with the reason', async () => {
    const windows: Array<{ sessionId: string; run?: unknown }> = [];

    const { index } = await enrichCosts([copilotRun('no-start')] as never[], recordingDeps(windows));

    expect(windows).toEqual([]);
    expect(index.get('no-start')).toMatchObject({
      priced: false,
      usageUnavailableReason: 'No start time on the CodeMie record of this Copilot run — its window of the shared session is unknown',
    });
  });
});

describe('enrichCosts — dispatch cost attribution', () => {
  it('attributes cost, tokens, and tools to a dispatch when subagent matches by toolUseId', async () => {
    const subagentMessages = [
      {
        timestamp: '2026-06-08T10:02:00Z',
        requestId: 'req-sub-1',
        message: {
          id: 'msg-sub-1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
            { type: 'tool_use', id: 'tool-2', name: 'Bash', input: {} },
            { type: 'tool_use', id: 'tool-3', name: 'Read', input: {} },
          ],
        },
      },
    ];

    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/parent.jsonl',
      parseNative: async () =>
        ({
          sessionId: 'parent-1',
          agentName: 'claude',
          metadata: {},
          messages: [
            {
              timestamp: '2026-06-08T10:00:00Z',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'toolu_dispatch_1', name: 'Agent', input: { subagent_type: 'tech-analyst' } }],
              },
            },
            {
              timestamp: '2026-06-08T10:05:00Z',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_dispatch_1', content: 'done' }],
              },
            },
          ],
          subagents: [
            {
              agentId: 'agent-abc',
              filePath: '/fake/parent-1/subagents/agent-abc.jsonl',
              messages: subagentMessages,
              toolUseId: 'toolu_dispatch_1',
              agentType: 'tech-analyst',
            },
          ],
        }) as never,
    };

    const rawSession = [{ sessionId: 'parent-1', startEvent: { agentName: 'claude' }, deltas: [] }] as never[];
    const { index } = await enrichCosts(rawSession, deps);
    const cost = index.get('parent-1')!;

    expect(cost.priced).toBe(true);
    expect(cost.dispatches).toBeDefined();
    const dispatch = cost.dispatches!.find(d => d.name === 'tech-analyst');
    expect(dispatch).toBeDefined();
    expect(dispatch!.costUSD).toBeGreaterThan(0);
    expect(dispatch!.tokens?.input).toBe(100_000);
    expect(dispatch!.tokens?.output).toBe(500);

    expect(dispatch!.tools).toBeDefined();
    const readTool = dispatch!.tools!.find(t => t.name === 'Read');
    const bashTool = dispatch!.tools!.find(t => t.name === 'Bash');
    expect(readTool?.calls).toBe(2);
    expect(bashTool?.calls).toBe(1);

    // _toolUseId must NOT be in the stored dispatch (stripped before storage)
    expect((dispatch as { _toolUseId?: string })._toolUseId).toBeUndefined();
  });

  it('leaves dispatch cost undefined when no subagent matches (graceful degradation)', async () => {
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/parent.jsonl',
      parseNative: async () =>
        ({
          sessionId: 'parent-2',
          agentName: 'claude',
          metadata: {},
          messages: [
            {
              timestamp: '2026-06-08T10:00:00Z',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'toolu_no_meta', name: 'Agent', input: { subagent_type: 'Explore' } }],
              },
            },
            {
              timestamp: '2026-06-08T10:01:00Z',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_no_meta', content: 'done' }],
              },
            },
          ],
          subagents: undefined,
        }) as never,
    };

    const rawSession = [{ sessionId: 'parent-2', startEvent: { agentName: 'claude' }, deltas: [] }] as never[];
    const { index } = await enrichCosts(rawSession, deps);
    const cost = index.get('parent-2')!;

    const dispatch = cost.dispatches?.find(d => d.name === 'Explore');
    expect(dispatch).toBeDefined();
    expect(dispatch!.costUSD).toBeUndefined();
    expect(dispatch!.tokens).toBeUndefined();
    expect(dispatch!.tools).toBeUndefined();
  });

  it('attributes cost to a skill dispatch from the session\'s own usage records in its time window', async () => {
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/parent.jsonl',
      parseNative: async () =>
        ({
          sessionId: 'parent-3',
          agentName: 'claude',
          metadata: {},
          messages: [
            {
              timestamp: '2026-06-08T10:00:00Z',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'toolu_skill_1', name: 'Skill', input: { skill: 'code-review' } }],
              },
            },
            // Inside the skill's window [10:00:00, 10:00:30] — must be attributed.
            {
              timestamp: '2026-06-08T10:00:10Z',
              requestId: 'req-skill-1',
              message: { id: 'msg-skill-1', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 200_000, output_tokens: 0 } },
            },
            {
              timestamp: '2026-06-08T10:00:30Z',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_skill_1', content: 'done' }],
              },
            },
            // Outside the skill's window (after it ends) — must NOT be attributed.
            {
              timestamp: '2026-06-08T10:05:00Z',
              requestId: 'req-after',
              message: { id: 'msg-after', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } },
            },
          ],
        }) as never,
    };

    const rawSession = [{ sessionId: 'parent-3', startEvent: { agentName: 'claude' }, deltas: [] }] as never[];
    const { index } = await enrichCosts(rawSession, deps);
    const cost = index.get('parent-3')!;

    const dispatch = cost.dispatches!.find((d) => d.kind === 'skill' && d.name === 'code-review');
    expect(dispatch).toBeDefined();
    expect(dispatch!.tokens?.input).toBe(200_000); // only the in-window record, not the 1M after
    expect(dispatch!.costUSD).toBeCloseTo(0.6, 6); // 200k input @ $3/1M sonnet-4-5
  });

  it('leaves skill dispatch cost undefined when durationMs is 0 (no window to attribute from)', async () => {
    const deps: EnricherDeps = {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/fake/parent.jsonl',
      parseNative: async () =>
        ({
          sessionId: 'parent-4',
          agentName: 'claude',
          metadata: {},
          messages: [
            {
              timestamp: '2026-06-08T10:00:00Z',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'toolu_skill_2', name: 'Skill', input: { skill: 'orphan-skill' } }],
              },
            },
            // No matching tool_result → 0-duration marker (dispatch-extractor.ts line 105).
          ],
        }) as never,
    };
    const rawSession = [{ sessionId: 'parent-4', startEvent: { agentName: 'claude' }, deltas: [] }] as never[];
    const { index } = await enrichCosts(rawSession, deps);
    const cost = index.get('parent-4')!;
    const dispatch = cost.dispatches!.find((d) => d.kind === 'skill' && d.name === 'orphan-skill');
    expect(dispatch).toBeDefined();
    expect(dispatch!.costUSD).toBeUndefined();
    expect(dispatch!.tokens).toBeUndefined();
  });
});

describe('enrichCosts — nested Claude ownership', () => {
  it('preserves sub-cent precision until display formatting', () => {
    const records: UsageRecord[] = [1, 2].map((ts) => ({
      key: null, ts, model: 'gpt-5-nano',
      usage: { input: 0, output: 0, cacheRead: 1, cacheCreation: 0, cacheCreation1h: 0, total: 1 },
    }));
    expect(buildCostSeries(records).map((point) => point.cost)).toEqual([0.000000005, 0.00000001]);
  });

  const timestamp = (seconds: number) => new Date(Date.UTC(2026, 5, 8, 10, 0, seconds)).toISOString();
  const response = (id: string | null, seconds: number, input: number, extra = {}, model = 'claude-sonnet-4-5') => ({
    timestamp: timestamp(seconds), ...(id && { requestId: `req-${id}` }),
    message: { ...(id && { id }), role: 'assistant', model, usage: { input_tokens: input, ...extra } },
  });
  const invoke = (id: string, seconds: number, kind: 'Agent' | 'Skill' = 'Agent') => ({
    timestamp: timestamp(seconds), message: { role: 'assistant', content: [
      { type: 'tool_use', id, name: kind, input: kind === 'Skill' ? { skill: id } : { subagent_type: id } },
    ] },
  });
  const result = (id: string, seconds: number) => ({
    timestamp: timestamp(seconds), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
  });
  const family = () => ({
    sessionId: 'nested', agentName: 'claude', metadata: {}, messages: [
      invoke('a', 0), invoke('b', 1), invoke('root-skill', 0, 'Skill'), invoke('overlap', 1, 'Skill'),
      response('root', 5, 10, { output_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 4, cache_creation: { ephemeral_1h_input_tokens: 1 } }),
      result('root-skill', 20), result('overlap', 22), response('root-late', 30, 5),
    ], subagents: [
      { agentId: 'child', toolUseId: 'a', parentAgentId: 'root', filePath: '/fake/child.jsonl', messages: [
        invoke('g', 3), invoke('child-skill', 4, 'Skill'),
        response('child', 6, 40, { output_tokens: 3, cache_read_input_tokens: 50, cache_creation_input_tokens: 6, cache_creation: { ephemeral_1h_input_tokens: 2 } }, 'claude-haiku-4-5'),
        response('root', 7, 10, { output_tokens: 4, cache_read_input_tokens: 20, cache_creation_input_tokens: 4, cache_creation: { ephemeral_1h_input_tokens: 1 } }),
        result('child-skill', 15),
      ] },
      { agentId: 'grandchild', toolUseId: 'g', parentAgentId: 'child', filePath: '/fake/grandchild.jsonl', messages: [response('grandchild', 8, 7, { output_tokens: 1 })] },
      { agentId: 'sibling', toolUseId: 'b', parentAgentId: 'root', filePath: '/fake/sibling.jsonl', messages: [response(null, 9, 11)] },
      { agentId: 'unlinked', filePath: '/fake/unlinked.jsonl', messages: [response('unlinked', 10, 13)] },
    ],
  });
  const enrichFamily = async (parsed = family()) => {
    const { index } = await enrichCosts([{ sessionId: parsed.sessionId, startEvent: { agentName: 'claude' }, deltas: [] }] as never[], {
      ...baseDeps, parseNative: async () => parsed as never,
    });
    return index.get(parsed.sessionId)!;
  };

  it('reconciles disjoint own allocations, inclusive ancestry, model totals and the series endpoint', async () => {
    const cost = await enrichFamily();
    const child = cost.dispatches!.find((dispatch) => dispatch.id === 'a')!;
    const grandchild = cost.dispatches!.find((dispatch) => dispatch.id === 'g')!;
    const sibling = cost.dispatches!.find((dispatch) => dispatch.id === 'b')!;

    expect(child.tokens?.total).toBe(99);
    expect(child.inclusiveTokens?.total).toBe(107);
    expect(child.costUSD).toBeCloseTo(0.000069, 12);
    expect(child.inclusiveCostUSD).toBeCloseTo(0.000105, 12);
    expect(grandchild.tokens?.total).toBe(8);
    expect(grandchild.inclusiveTokens?.total).toBe(8);
    expect(cost.rootOwnTokens?.total).toBe(43);
    expect(cost.rootOwnCostUSD).toBeCloseTo(0.00012825, 12);
    expect(cost.unlinkedTokens?.total).toBe(13);
    expect(cost.unlinkedCostUSD).toBeCloseTo(0.000039, 12);
    expect(cost.unlinkedAgentIds).toEqual(['unlinked']);
    expect(cost.tokens.total).toBe(174);
    expect(cost.costUSD).toBeCloseTo(0.00030525, 12);
    expect(cost.tokens.total).toBe(cost.rootOwnTokens!.total + child.inclusiveTokens!.total + sibling.inclusiveTokens!.total + cost.unlinkedTokens!.total);
    expect(cost.costUSD).toBeCloseTo(cost.rootOwnCostUSD! + child.inclusiveCostUSD! + sibling.inclusiveCostUSD! + cost.unlinkedCostUSD!, 12);
    expect(cost.perModel.map((model) => [model.model, model.tokens.total])).toEqual([
      ['claude-haiku-4-5', 99], ['claude-sonnet-4-5', 75],
    ]);
    expect(cost.costSeries!.at(-1)!.cost).toBeCloseTo(cost.costUSD, 12);
    expect(cost.costSeries!.at(-1)!.tokens).toBe(174);
    expect(child).toMatchObject({ attributionStatus: 'exact', attributionScope: 'own' });
  });

  it('limits overlapping skill estimates to their owner without absorbing concurrent descendants', async () => {
    const cost = await enrichFamily();
    const skills = cost.dispatches!.filter((dispatch) => dispatch.kind === 'skill');
    expect(skills.map((skill) => [skill.name, skill.tokens?.total])).toEqual([
      ['root-skill', 38], ['overlap', 38], ['child-skill', 99],
    ]);
    for (const skill of skills) expect(skill).toMatchObject({ attributionStatus: 'estimated', attributionScope: 'owner-window' });
    expect(cost.tokens.total).toBe(174);
    expect(cost.costUSD).toBeCloseTo(0.00030525, 12);
  });

  it('never reintroduces another session’s accepted responses into agent allocations', async () => {
    const replay = response('shared', 1, 100);
    const sessions = ['first', 'second', 'third'].map((sessionId, index) => ({ sessionId, startEvent: { agentName: 'claude', data: { startTime: index } }, deltas: [] }));
    const { index } = await enrichCosts(sessions as never[], { ...baseDeps, parseNative: async (_agent, _file, sessionId) => ({
      sessionId, agentName: 'claude', metadata: {},
      messages: sessionId === 'first' ? [replay] : [invoke('a', 0)],
      subagents: sessionId === 'first' ? [] : [{ agentId: 'child', toolUseId: 'a', parentAgentId: 'root', filePath: '/fake/child.jsonl', messages: [replay, ...(sessionId === 'second' ? [response('fresh', 2, 7)] : [])] }],
    }) as never });

    expect(index.get('first')!.tokens.total).toBe(100);
    expect(index.get('second')!.tokens.total).toBe(7);
    expect(index.get('second')!.dispatches![0]).toMatchObject({ tokens: { total: 7 }, inclusiveTokens: { total: 7 }, attributionStatus: 'exact' });
    expect(index.get('third')!.tokens.total).toBe(0);
    expect(index.get('third')!.dispatches![0]).toMatchObject({ tokens: { total: 0 }, inclusiveTokens: { total: 0 }, costUSD: 0 });
  });

  it('exposes conflicting ownership as unlinked spend instead of inventing an allocation', async () => {
    const parsed = family();
    parsed.subagents[0].parentAgentId = 'wrong-owner';
    const cost = await enrichFamily(parsed);
    expect(cost.dispatches!.find((dispatch) => dispatch.id === 'a')).toMatchObject({ relationshipStatus: 'conflict', attributionStatus: 'ambiguous' });
    expect(cost.dispatches!.find((dispatch) => dispatch.id === 'a')!.tokens).toBeUndefined();
    expect(cost.unlinkedTokens?.total).toBe(120);
    expect(cost.unlinkedAgentIds).toEqual(['child', 'grandchild', 'unlinked']);
    expect(cost.tokens.total).toBe(174);
  });

  it('keeps cyclic transcript ownership out of inclusive root allocations', async () => {
    const parsed = family();
    parsed.subagents[0].parentAgentId = 'grandchild';
    parsed.subagents[1].messages.push(invoke('a', 12) as never);
    parsed.messages = parsed.messages.filter((row) => !(row.message.content?.some((block) => 'id' in block && block.id === 'a')));
    const cost = await enrichFamily(parsed);
    expect(cost.dispatches!.filter((dispatch) => ['a', 'g'].includes(dispatch.id!)).map((dispatch) => dispatch.attributionStatus)).toEqual(['ambiguous', 'ambiguous']);
    expect(cost.unlinkedTokens?.total).toBe(120);
    expect(cost.tokens.total).toBe(174);
  });

  it('counts each tool only for its canonical transcript owner despite progressive replay', async () => {
    const parsed = family();
    const tool = (id: string) => ({ timestamp: timestamp(11), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } });
    parsed.messages.push(tool('shared-tool') as never);
    parsed.subagents[0].messages.push(tool('shared-tool') as never, tool('child-tool') as never, tool('child-tool') as never);
    const cost = await enrichFamily(parsed);
    expect(cost.dispatches!.find((dispatch) => dispatch.id === 'a')!.tools!.find((entry) => entry.name === 'Read')?.calls).toBe(1);
  });
});

describe('acceptance: TTL-aware pricing against real transcripts', () => {
  const BASE = `${process.env.HOME}/.claude/projects/${process.cwd().replace(/[/_]/g, '-')}`;

  // Skip in CI or when local Claude transcripts are not present.
  const itLocal = process.env.CI ? it.skip : it;

  function hasTranscripts(paths: string[]): boolean {
    return paths.every((p) => existsSync(p));
  }

  function sessionEntry(sessionId: string, filePath: string, agentName = 'claude', startTime = 1) {
    return {
      sessionId,
      agentSessionFile: filePath,
      startEvent: { agentName, data: { startTime } },
      deltas: [],
    };
  }

  itLocal('session 6e8bfbe2: TTL-aware pricing yields the correct total', async () => {
    const sessions = [
      sessionEntry('6e8bfbe2-7a9a-4b1d-800b-ae72ee6dec9d', `${BASE}/6e8bfbe2-7a9a-4b1d-800b-ae72ee6dec9d.jsonl`),
      sessionEntry('agent-a66f1ecadbe8beed6', `${BASE}/6e8bfbe2-7a9a-4b1d-800b-ae72ee6dec9d/subagents/agent-a66f1ecadbe8beed6.jsonl`, 'claude', 2),
    ];
    if (!hasTranscripts(sessions.map((s) => s.agentSessionFile))) {
      return;
    }
    const { index } = await enrichCosts(sessions, realDeps);
    const total = [...index.values()].reduce((s, c) => s + c.costUSD, 0);
    expect(total).toBeCloseTo(4.88435635, 3);
  });

  itLocal('session d3128339: TTL-aware pricing yields the correct total', async () => {
    const sessions = [
      sessionEntry('d3128339-ed05-41d5-98b0-2a89932b4d3b', `${BASE}/d3128339-ed05-41d5-98b0-2a89932b4d3b.jsonl`),
      sessionEntry('agent-a0444580f67c6ec00', `${BASE}/d3128339-ed05-41d5-98b0-2a89932b4d3b/subagents/agent-a0444580f67c6ec00.jsonl`, 'claude', 2),
      sessionEntry('agent-a2b09a8c62ba62d84', `${BASE}/d3128339-ed05-41d5-98b0-2a89932b4d3b/subagents/agent-a2b09a8c62ba62d84.jsonl`, 'claude', 3),
    ];
    if (!hasTranscripts(sessions.map((s) => s.agentSessionFile))) {
      return;
    }
    const { index } = await enrichCosts(sessions, realDeps);
    const total = [...index.values()].reduce((s, c) => s + c.costUSD, 0);
    expect(total).toBeCloseTo(1.27628500, 3);
  });
});

describe('buildCostSeries', () => {
  const rec = (ts: number | null, model: string, input: number): UsageRecord =>
    ({ key: null, ts, model, usage: { input, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: input } });

  it('emits a cumulative series; final point equals the summed tokens', () => {
    const s = buildCostSeries([rec(1000, 'claude-sonnet-4-6', 10), rec(2000, 'claude-sonnet-4-6', 20)]);
    expect(s).toHaveLength(2);
    expect(s[0].t).toBe(1000);
    expect(s[1].tokens).toBe(30); // cumulative
    expect(s[1].cost).toBeGreaterThanOrEqual(s[0].cost); // monotonic
  });
  it('returns [] for fewer than 2 records', () => {
    expect(buildCostSeries([rec(1000, 'claude-sonnet-4-6', 10)])).toEqual([]);
  });
  it('falls back to 1-based ordinals when any record lacks a timestamp', () => {
    const s = buildCostSeries([rec(null, 'claude-sonnet-4-6', 10), rec(2000, 'claude-sonnet-4-6', 20)]);
    expect(s.map((p) => p.t)).toEqual([1, 2]);
  });
  it('downsamples to MAX_SERIES_POINTS keeping first and last', () => {
    const many = Array.from({ length: 200 }, (_, i) => rec(i + 1, 'claude-sonnet-4-6', 1));
    const s = buildCostSeries(many);
    expect(s.length).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(s[0].t).toBe(1);
    expect(s[s.length - 1].t).toBe(200);
    expect(s[s.length - 1].tokens).toBe(200); // last cumulative total preserved
  });
});

/**
 * Session-level rollup of routing classifier cost. Drives the real reader by feeding routing
 * headers through parseNative, so these also pin the reader→enricher contract.
 */
describe('enrichCosts — routing classifier cost', () => {
  /** One priced assistant turn (1M input @ $3/1M sonnet-4-5 => $3) plus routing headers. */
  const turn = (routing: Record<string, unknown>) => ({
    message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 1_000_000, output_tokens: 0 }, ...routing },
  });

  const depsWith = (turns: unknown[]): EnricherDeps => ({
    ...baseDeps,
    parseNative: async () =>
      ({ sessionId: 's1', agentName: 'claude', metadata: {}, messages: turns }) as never,
  });

  // The proxy emits one canonical x-codemie-routing-* header set regardless of which backend
  // mechanism decided — routingFamily is opaque, informational data, not a discriminant here.
  const ROUTED_BILLED = {
    'x-codemie-routing-tier': 'complex',
    'x-codemie-routing-family': 'switchyard',
    'x-codemie-routing-classifier-cost-usd': '0.0072204',
  };

  it('sums classifier cost and folds it into the session total', async () => {
    const { index } = await enrichCosts(raw, depsWith([turn(ROUTED_BILLED)]));
    const c = index.get('s1')!;
    expect(c.classifierCostUSD).toBeCloseTo(0.0072204, 8);
    expect(c.routingCostKnown).toBe(true);
    expect(c.costUSD).toBeCloseTo(3 + 0.0072204, 6); // base cost + routing overhead
  });

  it('accumulates classifier cost across turns', async () => {
    const second = { ...ROUTED_BILLED, 'x-codemie-routing-classifier-cost-usd': '0.0064691' };
    const { index } = await enrichCosts(raw, depsWith([turn(ROUTED_BILLED), turn(second)]));
    expect(index.get('s1')!.classifierCostUSD).toBeCloseTo(0.0072204 + 0.0064691, 8);
  });

  it('reports cost unknown when any routed turn omits classifier headers', async () => {
    const bare = { 'x-codemie-routing-tier': 'complex', 'x-codemie-routing-family': 'switchyard' };
    const { index } = await enrichCosts(raw, depsWith([turn(ROUTED_BILLED), turn(bare)]));
    const c = index.get('s1')!;
    expect(c.routingCostKnown).toBe(false);
    // The measured turn still contributes — the total is an understatement, not a blank.
    expect(c.classifierCostUSD).toBeCloseTo(0.0072204, 8);
  });

  it('leaves routing fields absent for a session with no routed turns', async () => {
    const { index } = await enrichCosts(raw, depsWith([turn({})]));
    const c = index.get('s1')!;
    expect(c.routingCostKnown).toBeUndefined();
    expect(c.classifierCostUSD).toBeUndefined();
    expect(c.costUSD).toBeCloseTo(3, 6);
  });
});

describe('realDeps.loadAgentSessionFile', () => {
  it('resolves the transcript of a completed /clear generation completed_<uuid>-<gen>.json', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'cost-enricher-'));
    const previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    try {
      mkdirSync(join(home, 'sessions'), { recursive: true });
      const id = 'eddd66b2-0e73-4167-841c-9263207870ae-gen-alpha';
      writeFileSync(
        join(home, 'sessions', `completed_${id}.json`),
        JSON.stringify({ correlation: { agentSessionFile: '/transcripts/gen-alpha.jsonl' } })
      );

      expect(await realDeps.loadAgentSessionFile({ sessionId: id } as never)).toBe('/transcripts/gen-alpha.jsonl');
    } finally {
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('resolves the runtimeCheckpoint transcript of a record whose agentSessionFile is gone', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'cost-enricher-'));
    const previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    try {
      mkdirSync(join(home, 'sessions'), { recursive: true });
      const id = 'eddd66b2-0e73-4167-841c-9263207870ae';
      const livePath = join(home, 'folder-b.jsonl');
      writeFileSync(livePath, '');
      writeFileSync(
        join(home, 'sessions', `${id}.json`),
        JSON.stringify({
          correlation: { agentSessionFile: join(home, 'folder-a-gone.jsonl') },
          runtimeCheckpoint: { transcriptPath: livePath },
        })
      );

      expect(await realDeps.loadAgentSessionFile({ sessionId: id } as never)).toBe(livePath);
    } finally {
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
