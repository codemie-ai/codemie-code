/**
 * LiteLLM price file loader unit tests.
 *
 * The loader reads only the file bundled with the package; it never downloads a newer one. CODEMIE_HOME
 * points at a fresh temp dir in each test, so the real ~/.codemie is never touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BUNDLED_SIDECAR = join(__dirname, '..', 'litellm', 'model_prices.source.json');

type Rows = Record<string, Record<string, unknown>>;

/** A price file that passes the usability rule: >= 500 entries, one claude-* key with a price. */
function makeUsableFile(inputCost = 0.000003): Rows {
  const rows: Rows = {
    sample_spec: { mode: 'chat' },
    'claude-test-model': { input_cost_per_token: inputCost, output_cost_per_token: inputCost * 5 }
  };
  for (let i = 0; i < 600; i++) {
    rows[`filler-model-${i}`] = { input_cost_per_token: 0.000001, litellm_provider: 'filler' };
  }
  return rows;
}

describe('litellm-prices', () => {
  let home: string;
  let previousHome: string | undefined;

  const load = async () => {
    vi.resetModules();
    return import('../litellm-prices.js');
  };

  beforeEach(() => {
    previousHome = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'litellm-prices-test-'));
    process.env.CODEMIE_HOME = home;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns the bundled copy with the sidecar date', async () => {
    const { loadLiteLlmPrices } = await load();
    const sidecar = JSON.parse(readFileSync(BUNDLED_SIDECAR, 'utf-8')) as { source_date: string };

    const file = loadLiteLlmPrices();

    expect(file.sourceDate).toBe(sidecar.source_date);
    expect(Object.keys(file.rows).length).toBeGreaterThanOrEqual(500);
    expect(file.rows).not.toHaveProperty('sample_spec');
  });

  it('ignores a price file left in the old cache dir by an earlier version', async () => {
    const oldCacheDir = join(home, 'cache', 'litellm-prices');
    mkdirSync(oldCacheDir, { recursive: true });
    writeFileSync(join(oldCacheDir, 'model_prices.2030-06-10.json'), JSON.stringify(makeUsableFile(0.000007)));
    const { loadLiteLlmPrices } = await load();
    const sidecar = JSON.parse(readFileSync(BUNDLED_SIDECAR, 'utf-8')) as { source_date: string };

    const file = loadLiteLlmPrices();

    expect(file.sourceDate).toBe(sidecar.source_date);
    expect(file.rows).not.toHaveProperty('claude-test-model');
  });

  it('makes no network request', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('the price loader must not use the network');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { loadLiteLlmPrices } = await load();

    expect(() => loadLiteLlmPrices()).not.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('memoises the result per process until it is reset', async () => {
    const { loadLiteLlmPrices, resetLiteLlmPricesCache } = await load();

    const first = loadLiteLlmPrices();

    expect(loadLiteLlmPrices()).toBe(first);

    resetLiteLlmPricesCache();
    const second = loadLiteLlmPrices();
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  describe('isUsableLiteLlmFile', () => {
    it('accepts a file with enough entries and a priced claude-* key', async () => {
      const { isUsableLiteLlmFile } = await load();
      expect(isUsableLiteLlmFile(makeUsableFile())).toBe(true);
    });

    it('rejects non-objects', async () => {
      const { isUsableLiteLlmFile } = await load();
      expect(isUsableLiteLlmFile(null)).toBe(false);
      expect(isUsableLiteLlmFile([])).toBe(false);
      expect(isUsableLiteLlmFile('x')).toBe(false);
    });

    it('rejects a file with fewer than 500 entries', async () => {
      const { isUsableLiteLlmFile } = await load();
      const rows = makeUsableFile();
      for (let i = 0; i < 150; i++) delete rows[`filler-model-${i}`];
      expect(isUsableLiteLlmFile(rows)).toBe(false);
    });

    it('rejects a file with no claude-* key carrying a numeric input cost', async () => {
      const { isUsableLiteLlmFile } = await load();
      const rows = makeUsableFile();
      rows['claude-test-model'] = { input_cost_per_token: '0.000003' };
      expect(isUsableLiteLlmFile(rows)).toBe(false);
    });
  });
});
