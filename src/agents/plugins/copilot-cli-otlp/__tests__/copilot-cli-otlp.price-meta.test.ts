import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'cop-otlp-price-meta-'));
process.env.CODEMIE_HOME = join(root, 'codemie');
process.env.COPILOT_HOME = join(root, 'copilot');

// Lets a test make price_meta building fail, as a missing or unusable bundled price file does.
const priceMetaFault = vi.hoisted(() => ({ throw: false }));
vi.mock('@/utils/price-meta.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/price-meta.js')>();
  return {
    ...actual,
    buildPriceMeta: (...args: Parameters<typeof actual.buildPriceMeta>) => {
      if (priceMetaFault.throw) throw new Error('Bundled LiteLLM price file is missing or unusable');
      return actual.buildPriceMeta(...args);
    },
  };
});

import { buildStopPass } from '../copilot-cli-otlp.stop-pass.js';
import { buildDeferredUsageEvents, buildSessionSummaryEvent, EMPTY_COUNTERS, stableEventId } from '../copilot-cli-otlp.usage.js';
import { readSessionState } from '../copilot-cli-otlp.state.js';
import { buildPriceMeta, priceMetaDiscriminator, type PriceMeta } from '@/utils/price-meta.js';

const SID = '22222222-3333-4444-5555-666666666666';
const SUMMARY = 'agent.session.summary';

afterAll(() => rmSync(root, { recursive: true, force: true }));

const ev = (type: string, data: unknown, ts: string) => ({ type, data, timestamp: ts });
const record = (model: string, id: string, ts: string, initiator = 'user') =>
  ev('session.usage_record', { usage: { model, apiCallId: id, inputTokens: 5, outputTokens: 1, initiator } }, ts);
const line = (e: unknown): string => `${JSON.stringify(e)}\n`;
const usageRows = (events: Record<string, unknown>[]): Record<string, unknown>[] =>
  events.filter((e) => e.type === 'agent.usage.request');
const modelsOf = (meta: unknown): string[] => Object.keys((meta as PriceMeta).models);

describe('agentStop price_meta', () => {
  const stateRoot = join(root, 'copilot', 'session-state');
  const file = join(stateRoot, SID, 'events.jsonl');

  beforeEach(() => {
    rmSync(join(root, 'codemie'), { recursive: true, force: true });
    mkdirSync(join(stateRoot, SID), { recursive: true });
    writeFileSync(file, line(ev('session.start', { startTime: '2026-01-01T00:00:00.000Z' }, '2026-01-01T00:00:00.000Z'))
      + line(record('claude-sonnet-4.5', 'a1', '2026-01-01T00:00:01.000Z'))
      + line(record('gpt-5.2', 'a2', '2026-01-01T00:00:02.000Z', 'sub-agent')));
  });

  it('the first pass puts price_meta keyed by the billable model on the first row only', async () => {
    const pass = buildStopPass(SID);
    const rows = usageRows(pass?.events ?? []);
    expect(rows).toHaveLength(2);
    expect(modelsOf(rows[0].price_meta)).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
    expect(rows[1]).not.toHaveProperty('price_meta');
    await pass?.commit();
    expect(readSessionState(SID).priceMetaModels).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
  });

  it('a later pass with no new model puts no meta on any row; a new model brings a meta covering old and new', async () => {
    await buildStopPass(SID)?.commit();

    writeFileSync(file, line(record('claude-sonnet-4.5', 'a3', '2026-01-01T00:00:03.000Z')), { flag: 'a' });
    const second = buildStopPass(SID);
    expect(usageRows(second?.events ?? []).some((r) => 'price_meta' in r)).toBe(false);
    expect(modelsOf(second?.events.at(-1)?.price_meta)).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
    await second?.commit();

    writeFileSync(file, line(record('gpt-5.2', 'a4', '2026-01-01T00:00:04.000Z'))
      + line(record('claude-haiku-4.5', 'a5', '2026-01-01T00:00:05.000Z')), { flag: 'a' });
    const third = usageRows(buildStopPass(SID)?.events ?? []);
    expect(modelsOf(third[0].price_meta)).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-5', 'gpt-5.2']);
    expect(third[1]).not.toHaveProperty('price_meta');
  });

  it('still builds the usage rows and the summary, without meta, when the price file cannot be used', async () => {
    priceMetaFault.throw = true;
    try {
      const pass = buildStopPass(SID);
      const events = pass?.events ?? [];

      expect(usageRows(events)).toHaveLength(2);
      expect(events.some((e) => 'price_meta' in e)).toBe(false);
      expect(events.at(-1)?.type).toBe(SUMMARY);
      await pass?.commit();
      // Nothing was sent, so nothing counts as covered: the next working pass sends the meta.
      expect(readSessionState(SID).priceMetaModels ?? []).toEqual([]);
    } finally {
      priceMetaFault.throw = false;
    }
  });

  it('an uncommitted pass leaves the coverage untouched, so the next pass sends the meta again', () => {
    buildStopPass(SID); // spool rejected the batch: never committed
    expect(readSessionState(SID).priceMetaModels).toBeUndefined();
    expect(usageRows(buildStopPass(SID)?.events ?? [])[0]).toHaveProperty('price_meta');
  });

  it('the incremental summary carries the meta and its id includes the meta discriminator', () => {
    const summary = buildStopPass(SID)?.events.at(-1) as Record<string, unknown>;
    expect(summary.type).toBe(SUMMARY);
    const meta = summary.price_meta as PriceMeta;
    expect(modelsOf(meta)).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
    expect(summary.event_id).toBe(stableEventId(SUMMARY, SID, `incremental:2026-01-01T00:00:02.000Z:${priceMetaDiscriminator(meta)}`));
  });

  it('a session with no priceable model sends no meta and keeps the legacy summary id', () => {
    writeFileSync(file, line(record('not-a-real-model-xyz', 'b1', '2026-01-01T00:00:01.000Z')));
    const events = buildStopPass(SID)?.events ?? [];
    expect(events.some((e) => 'price_meta' in e)).toBe(false);
    expect(events.at(-1)?.event_id).toBe(stableEventId(SUMMARY, SID, 'incremental:2026-01-01T00:00:01.000Z'));
  });
});

describe('buildSessionSummaryEvent price_meta', () => {
  const base = {
    sessionId: SID,
    phase: 'incremental' as const,
    counters: EMPTY_COUNTERS,
    details: { filesWritten: [], filesEdited: [], linesAdded: null, linesRemoved: null },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:09.000Z',
    usagePartial: false,
  };

  it('without a meta the summary is byte-identical to today (no key, legacy id)', () => {
    const plain = buildSessionSummaryEvent(base);
    expect(buildSessionSummaryEvent({ ...base, priceMeta: null })).toEqual(plain);
    expect(plain).not.toHaveProperty('price_meta');
    expect(plain.event_id).toBe(stableEventId(SUMMARY, SID, 'incremental:2026-01-01T00:00:09.000Z'));
  });

  it('a changed meta gets a new id; the same meta keeps it', () => {
    const one = buildPriceMeta([['claude-sonnet-4-5', undefined]]);
    const two = buildPriceMeta([['claude-sonnet-4-5', undefined], ['gpt-5.2', undefined]]);
    const a = buildSessionSummaryEvent({ ...base, priceMeta: one });
    const b = buildSessionSummaryEvent({ ...base, priceMeta: two });
    expect(a.price_meta).toEqual(one);
    expect(a.event_id).not.toBe(b.event_id);
    expect(a.event_id).not.toBe(buildSessionSummaryEvent(base).event_id);
    expect(buildSessionSummaryEvent({ ...base, priceMeta: one }).event_id).toBe(a.event_id);
  });
});

describe('daemon final pass', () => {
  it('attaches no price_meta to usage rows or the final summary', () => {
    const events = [
      ev('session.start', { startTime: '2026-01-01T00:00:00.000Z' }, '2026-01-01T00:00:00.000Z'),
      record('claude-sonnet-4.5', 'a1', '2026-01-01T00:00:01.000Z'),
      ev('session.shutdown', { modelMetrics: {} }, '2026-01-01T00:00:05.000Z'),
    ];
    const wire = buildDeferredUsageEvents({ session_id: SID }, events as never);
    expect(wire.map((e) => e.type)).toEqual(['agent.usage.request', SUMMARY]);
    expect(wire.some((e) => 'price_meta' in e)).toBe(false);
    expect(wire.at(-1)?.event_id).toBe(stableEventId(SUMMARY, SID, 'final:2026-01-01T00:00:05.000Z'));
  });
});
