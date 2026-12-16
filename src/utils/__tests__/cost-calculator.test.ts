/**
 * Cost calculator unit tests
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { emptyUsage, addUsage, costForUsage, costBreakdown } from '../cost-calculator.js';
import { lookupPrice } from '@/utils/pricing.js';

describe('cost-calculator', () => {
  it('emptyUsage is all zeros', () => {
    expect(emptyUsage()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 0 });
  });

  it('addUsage sums fields and total', () => {
    const a = { input: 10, output: 5, cacheRead: 2, cacheCreation: 1, cacheCreation1h: 0, total: 18 };
    expect(addUsage(emptyUsage(), a)).toEqual(a);
  });

  it('costForUsage applies per-1M pricing', () => {
    const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 2_000_000 };
    const price = { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 };
    expect(costForUsage(usage, price)).toBeCloseTo(18, 6); // 3 + 15
  });

  it('costForUsage includes cache read and creation', () => {
    const usage = { input: 0, output: 0, cacheRead: 1_000_000, cacheCreation: 1_000_000, cacheCreation1h: 0, total: 2_000_000 };
    const price = { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 };
    expect(costForUsage(usage, price)).toBeCloseTo(4.05, 6); // 0.3 + 3.75
  });

  it('costBreakdown splits per component and sums to costForUsage', () => {
    const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 2_000_000, cacheCreation: 1_000_000, cacheCreation1h: 0, total: 5_000_000 };
    const price = { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 };
    const b = costBreakdown(usage, price);
    expect(b.input).toBeCloseTo(3, 6);
    expect(b.output).toBeCloseTo(15, 6);
    expect(b.cacheRead).toBeCloseTo(0.6, 6);
    expect(b.cacheCreation).toBeCloseTo(3.75, 6);
    expect(b.total).toBeCloseTo(22.35, 6);
    expect(b.total).toBeCloseTo(costForUsage(usage, price), 6);
  });

  it('emptyUsage has cacheCreation1h === 0', () => {
    expect(emptyUsage().cacheCreation1h).toBe(0);
  });

  it('addUsage sums cacheCreation1h independently', () => {
    const a = { input: 0, output: 0, cacheRead: 0, cacheCreation: 100, cacheCreation1h: 60, total: 100 };
    const b = { input: 0, output: 0, cacheRead: 0, cacheCreation: 200, cacheCreation1h: 150, total: 200 };
    expect(addUsage(a, b).cacheCreation1h).toBe(210);
  });

  it('costBreakdown uses cacheWrite1h rate for all-1h tokens', () => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 1_000_000, cacheCreation1h: 1_000_000, total: 1_000_000 };
    const price = { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheWrite1h: 10.0 };
    const b = costBreakdown(usage, price);
    expect(b.cacheCreation).toBeCloseTo(10.0, 6);
    expect(b.total).toBeCloseTo(10.0, 6);
  });

  it('costBreakdown uses cacheCreation rate for all-5m tokens (cacheCreation1h === 0)', () => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 1_000_000, cacheCreation1h: 0, total: 1_000_000 };
    const price = { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheWrite1h: 10.0 };
    const b = costBreakdown(usage, price);
    expect(b.cacheCreation).toBeCloseTo(6.25, 6);
  });

  it('costBreakdown prices mixed 1h/5m buckets correctly', () => {
    // 1M at 1h-rate ($10) + 1M at 5m-rate ($6.25) = $16.25
    const usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 2_000_000, cacheCreation1h: 1_000_000, total: 2_000_000 };
    const price = { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheWrite1h: 10.0 };
    const b = costBreakdown(usage, price);
    expect(b.cacheCreation).toBeCloseTo(16.25, 6);
    expect(b.total).toBeCloseTo(b.input + b.output + b.cacheRead + b.cacheCreation, 9);
  });

  it.each([
    { model: 'claude-sonnet-5', input: 2, output: 10, cacheRead: 0.4, cacheCreation: 9, total: 21.4 },
    { model: 'claude-opus-5', input: 5, output: 25, cacheRead: 1, cacheCreation: 22.5, total: 53.5 },
  ])('prices $model mixed cache TTL usage once using the verified model entry', ({ model, ...expected }) => {
    // Creation is 3M total: 2M at 5m plus the 1M 1h subset, not 3M plus another 1M.
    const usage = {
      input: 1_000_000, output: 1_000_000, cacheRead: 2_000_000,
      cacheCreation: 3_000_000, cacheCreation1h: 1_000_000, total: 7_000_000,
    };
    const price = lookupPrice(model)!;
    const actual = costBreakdown(usage, price);
    // Per-1M rates are derived from LiteLLM's per-token values, so allow float noise.
    expect(actual.input).toBeCloseTo(expected.input, 12);
    expect(actual.output).toBeCloseTo(expected.output, 12);
    expect(actual.cacheRead).toBeCloseTo(expected.cacheRead, 12);
    expect(actual.cacheCreation).toBeCloseTo(expected.cacheCreation, 12);
    expect(actual.total).toBeCloseTo(expected.total, 12);
    expect(costForUsage(usage, price)).toBeCloseTo(expected.total, 12);
  });

  it('prices 1h writes at cacheCreation (not 1.6x) when cacheWrite1h is absent, and is partial', () => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 1000, cacheCreation1h: 1000, total: 1000 };
    const price = { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25 }; // no cacheWrite1h
    const b = costBreakdown(usage, price);
    expect(b.cacheCreation).toBeCloseTo((1000 * 6.25) / 1e6, 12);
    expect(b.status).toBe('partial');
  });

  it('charges cache reads at the input rate when cacheRead is absent, and is partial', () => {
    const usage = { input: 0, output: 0, cacheRead: 2000, cacheCreation: 0, cacheCreation1h: 0, total: 2000 };
    const price = { input: 3, output: 15, cacheCreation: 3.75, cacheWrite1h: 6 }; // no cacheRead
    const b = costBreakdown(usage, price);
    expect(b.cacheRead).toBeCloseTo((2000 * 3) / 1e6, 12);
    expect(b.status).toBe('partial');
  });

  it('leaves a fully priced row unchanged and priced', () => {
    const usage = { input: 1000, output: 500, cacheRead: 2000, cacheCreation: 400, cacheCreation1h: 100, total: 3900 };
    const price = { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75, cacheWrite1h: 6 };
    const b = costBreakdown(usage, price);
    expect(b.total).toBeCloseTo((1000 * 3 + 500 * 15 + 2000 * 0.3 + 300 * 3.75 + 100 * 6) / 1e6, 12);
    expect(b.status).toBe('priced');
  });
});

interface VectorRates { input?: number; output?: number; cache_read?: number; cache_write?: number; cache_write_1h?: number }
interface CostVector {
  name: string;
  rates: VectorRates;
  tokens: { input: number; output: number; cache_read: number; cache_write: number; cache_write_1h: number };
  cost_usd: number | null;
  status: 'priced' | 'partial' | 'unpriced';
}

const VECTORS_FILE = fileURLToPath(new URL('./fixtures/cost-vectors.json', import.meta.url));
const COST_VECTORS = JSON.parse(readFileSync(VECTORS_FILE, 'utf-8')) as { vectors_version: number; vectors: CostVector[] };

/** Fixture rates are USD per token; the CLI calculator takes per-1,000,000 rates. */
const perMillion = (rate: number | undefined): number | undefined => (rate === undefined ? undefined : rate * 1_000_000);

describe('shared cost vectors (fixtures/cost-vectors.json)', () => {
  it('has a version and at least one vector', () => {
    expect(COST_VECTORS.vectors_version).toBeGreaterThanOrEqual(1);
    expect(COST_VECTORS.vectors.length).toBeGreaterThan(0);
  });

  it.each(COST_VECTORS.vectors.map((v) => [v.name, v] as const))('%s', (_name, vector) => {
    const { tokens, rates } = vector;
    const usage = {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cache_read,
      cacheCreation: tokens.cache_write,
      cacheCreation1h: tokens.cache_write_1h,
      total: tokens.input + tokens.output + tokens.cache_read + tokens.cache_write,
    };
    const price = {
      input: perMillion(rates.input),
      output: perMillion(rates.output),
      cacheRead: perMillion(rates.cache_read),
      cacheCreation: perMillion(rates.cache_write),
      cacheWrite1h: perMillion(rates.cache_write_1h),
    };
    const b = costBreakdown(usage, price);
    expect(b.status).toBe(vector.status);
    const cost = b.status === 'unpriced' ? null : b.total;
    if (vector.cost_usd === null) {
      expect(cost).toBeNull();
    } else {
      expect(cost).not.toBeNull();
      expect(Math.abs((cost as number) - vector.cost_usd)).toBeLessThan(1e-12);
    }
  });
});

describe('layering', () => {
  it('the Claude statusline prices through utils, never through the CLI command layer', () => {
    // Architecture guide: CLI -> Registry -> Plugin -> Core -> Utils, never reversed. The standalone
    // statusline bundle must not depend on a CLI analytics module.
    const source = readFileSync(
      fileURLToPath(new URL('../../agents/plugins/claude/plugin/statusline-cost.ts', import.meta.url)),
      'utf-8'
    );
    expect(source).not.toMatch(/from\s+['"]@\/cli\//);
    expect(source).toMatch(/from\s+'@\/utils\/cost-calculator\.js'/);
  });

  it('the report keeps its import path through the re-export, with the same functions', async () => {
    const reexport = await import('../../cli/commands/analytics/cost/cost-calculator.js');
    expect(reexport.costBreakdown).toBe(costBreakdown);
    expect(reexport.emptyUsage).toBe(emptyUsage);
  });
});
