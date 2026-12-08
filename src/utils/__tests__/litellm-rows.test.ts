/**
 * Pure LiteLLM row helpers: the statusline's runtime cache-file read must never throw and the packed
 * fallback must round-trip.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packLiteLlmRows, readNewestCachedLiteLlmFile, unpackLiteLlmRows } from '../litellm-rows.js';

function usableFile(inputCost: number): Record<string, Record<string, unknown>> {
  const rows: Record<string, Record<string, unknown>> = {
    sample_spec: { mode: 'chat' },
    'claude-test-model': { input_cost_per_token: inputCost },
  };
  for (let i = 0; i < 600; i++) rows[`filler-${i}`] = { input_cost_per_token: 1e-6 };
  return rows;
}

describe('readNewestCachedLiteLlmFile', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'litellm-rows-test-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('returns undefined for a missing dir without reporting it', () => {
    const skipped: string[] = [];
    expect(readNewestCachedLiteLlmFile(join(dir, 'absent'), '2026-01-01', '2026-12-31', (m) => skipped.push(m))).toBeUndefined();
    expect(skipped).toEqual([]);
  });

  it('skips a corrupt newest file and falls through to the next valid one', () => {
    writeFileSync(join(dir, 'model_prices.2026-06-02.json'), '{ not json');
    writeFileSync(join(dir, 'model_prices.2026-06-01.json'), JSON.stringify(usableFile(2e-6)));
    const picked = readNewestCachedLiteLlmFile(dir, '2026-01-01', '2026-12-31');
    expect(picked?.sourceDate).toBe('2026-06-01');
    expect(picked?.rows['claude-test-model'].input_cost_per_token).toBe(2e-6);
    expect(picked?.rows.sample_spec).toBeUndefined();
  });

  it('ignores files older than the minimum date or dated in the future', () => {
    writeFileSync(join(dir, 'model_prices.2025-12-31.json'), JSON.stringify(usableFile(1e-6)));
    writeFileSync(join(dir, 'model_prices.2027-01-01.json'), JSON.stringify(usableFile(1e-6)));
    expect(readNewestCachedLiteLlmFile(dir, '2026-01-01', '2026-12-31')).toBeUndefined();
  });
});

describe('packLiteLlmRows / unpackLiteLlmRows', () => {
  it('keeps only priced rows and their price fields, and round-trips', () => {
    const packed = packLiteLlmRows({
      'claude-a': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_creation_input_token_cost_above_1hr: 6e-6, mode: 'chat', litellm_provider: 'anthropic' },
      'claude-embed': { input_cost_per_token: 1e-6, mode: 'embedding' },
      'claude-free': { input_cost_per_token: 0 },
    });
    expect(Object.keys(packed)).toEqual(['claude-a']);
    expect(unpackLiteLlmRows(JSON.parse(JSON.stringify(packed)))).toEqual({
      'claude-a': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_creation_input_token_cost_above_1hr: 6e-6 },
    });
  });
});
