/**
 * LiteLLM price file loader unit tests.
 *
 * The cache dir lives under CODEMIE_HOME, which each test points at a fresh temp dir, so the
 * real ~/.codemie is never touched. "Today" is pinned with fake timers (Date only).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TODAY = '2030-06-15';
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
  let cacheDir: string;
  let previousHome: string | undefined;

  const writeCache = (date: string, body: unknown): void => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, `model_prices.${date}.json`),
      typeof body === 'string' ? body : JSON.stringify(body)
    );
  };

  const load = async () => {
    vi.resetModules();
    return import('../litellm-prices.js');
  };

  beforeEach(() => {
    previousHome = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'litellm-prices-test-'));
    process.env.CODEMIE_HOME = home;
    cacheDir = join(home, 'cache', 'litellm-prices');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('puts the cache dir under the CodeMie home', async () => {
    const { litellmCacheDir } = await load();
    expect(litellmCacheDir()).toBe(cacheDir);
  });

  it('returns the bundled copy with the sidecar date when the cache dir is empty', async () => {
    const { loadLiteLlmPrices } = await load();
    const sidecar = JSON.parse(readFileSync(BUNDLED_SIDECAR, 'utf-8')) as { source_date: string };

    const file = loadLiteLlmPrices();

    expect(file.origin).toBe('bundled');
    expect(file.sourceDate).toBe(sidecar.source_date);
    expect(Object.keys(file.rows).length).toBeGreaterThanOrEqual(500);
    expect(file.rows).not.toHaveProperty('sample_spec');
  });

  it('prefers a newer valid cache file over the bundled copy', async () => {
    writeCache('2030-06-10', makeUsableFile(0.000007));
    const { loadLiteLlmPrices } = await load();

    const file = loadLiteLlmPrices();

    expect(file.origin).toBe('cache');
    expect(file.sourceDate).toBe('2030-06-10');
    expect(file.rows['claude-test-model'].input_cost_per_token).toBe(0.000007);
    expect(file.rows).not.toHaveProperty('sample_spec');
  });

  it('does not parse the bundled price file when a cache file wins (reads only its sidecar)', async () => {
    writeCache('2030-06-10', makeUsableFile(0.000007));
    const bundledFile = join('litellm', 'model_prices.json');
    const reads: string[] = [];
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
          reads.push(String(path));
          return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
        }) as typeof actual.readFileSync,
      };
    });
    try {
      const { loadLiteLlmPrices } = await import('../litellm-prices.js');

      expect(loadLiteLlmPrices().origin).toBe('cache');
      expect(reads.some((path) => path.endsWith('model_prices.source.json'))).toBe(true);
      expect(reads.filter((path) => path.endsWith(bundledFile))).toEqual([]);
    } finally {
      vi.doUnmock('node:fs');
    }
  });

  it('picks the newest of several valid cache files', async () => {
    writeCache('2030-06-01', makeUsableFile(0.000001));
    writeCache('2030-06-12', makeUsableFile(0.000002));
    writeCache('2030-06-05', makeUsableFile(0.000003));
    const { loadLiteLlmPrices } = await load();

    const file = loadLiteLlmPrices();

    expect(file.sourceDate).toBe('2030-06-12');
    expect(file.rows['claude-test-model'].input_cost_per_token).toBe(0.000002);
  });

  it('ignores a truncated cache file and falls back to the bundled copy', async () => {
    writeCache('2030-06-10', JSON.stringify(makeUsableFile()).slice(0, 4000));
    const { loadLiteLlmPrices } = await load();

    expect(loadLiteLlmPrices().origin).toBe('bundled');
  });

  it('falls back to an older valid cache file when the newest is corrupt', async () => {
    writeCache('2030-06-12', '{ not json');
    writeCache('2030-06-08', makeUsableFile());
    const { loadLiteLlmPrices } = await load();

    const file = loadLiteLlmPrices();

    expect(file.origin).toBe('cache');
    expect(file.sourceDate).toBe('2030-06-08');
  });

  it('ignores a cache file dated after today', async () => {
    writeCache('2030-06-16', makeUsableFile());
    const { loadLiteLlmPrices } = await load();

    expect(loadLiteLlmPrices().origin).toBe('bundled');
  });

  it('ignores a cache file older than the bundled copy', async () => {
    writeCache('2000-01-01', makeUsableFile());
    const { loadLiteLlmPrices } = await load();

    expect(loadLiteLlmPrices().origin).toBe('bundled');
  });

  it('ignores files in the cache dir that do not match the dated name', async () => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'model_prices.json'), JSON.stringify(makeUsableFile()));
    writeFileSync(join(cacheDir, 'model_prices.2030-06-10.json.tmp'), JSON.stringify(makeUsableFile()));
    const { loadLiteLlmPrices } = await load();

    expect(loadLiteLlmPrices().origin).toBe('bundled');
  });

  it('memoises the result per process until the cache is reset', async () => {
    const { loadLiteLlmPrices, resetLiteLlmPricesCache } = await load();

    const first = loadLiteLlmPrices();
    writeCache('2030-06-10', makeUsableFile());

    expect(loadLiteLlmPrices()).toBe(first);

    resetLiteLlmPricesCache();
    expect(loadLiteLlmPrices().origin).toBe('cache');
  });

  describe('CODEMIE_PRICES_REFRESH=off', () => {
    afterEach(() => {
      delete process.env.CODEMIE_PRICES_REFRESH;
    });

    it('ignores cache files and uses only the bundled copy', async () => {
      writeCache('2030-06-10', makeUsableFile(0.000007));
      process.env.CODEMIE_PRICES_REFRESH = 'off';
      const { loadLiteLlmPrices } = await load();

      const file = loadLiteLlmPrices();

      expect(file.origin).toBe('bundled');
      expect(file.rows).not.toHaveProperty('claude-test-model');
    });
  });

  describe('recheckLiteLlmPrices', () => {
    it('keeps the memoised object while the cache dir is unchanged', async () => {
      writeCache('2030-06-10', makeUsableFile(0.000007));
      const { loadLiteLlmPrices, recheckLiteLlmPrices } = await load();
      const first = loadLiteLlmPrices();

      recheckLiteLlmPrices();

      expect(loadLiteLlmPrices()).toBe(first);
    });

    it('picks up a newer cache file that appeared after the first load', async () => {
      const { loadLiteLlmPrices, recheckLiteLlmPrices } = await load();
      expect(loadLiteLlmPrices().origin).toBe('bundled');
      writeCache('2030-06-12', makeUsableFile(0.000009));

      recheckLiteLlmPrices();

      const file = loadLiteLlmPrices();
      expect(file.origin).toBe('cache');
      expect(file.sourceDate).toBe('2030-06-12');
    });

    it('picks up a cache file rewritten in place (mtime changed)', async () => {
      writeCache('2030-06-10', makeUsableFile(0.000007));
      const { loadLiteLlmPrices, recheckLiteLlmPrices } = await load();
      expect(loadLiteLlmPrices().rows['claude-test-model'].input_cost_per_token).toBe(0.000007);
      writeCache('2030-06-10', makeUsableFile(0.000011));
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(cacheDir, 'model_prices.2030-06-10.json'), later, later);

      recheckLiteLlmPrices();

      expect(loadLiteLlmPrices().rows['claude-test-model'].input_cost_per_token).toBe(0.000011);
    });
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
