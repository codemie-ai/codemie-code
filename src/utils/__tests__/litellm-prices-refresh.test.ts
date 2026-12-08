/**
 * LiteLLM price file refresh unit tests.
 *
 * The cache dir lives under CODEMIE_HOME, pointed at a fresh temp dir per test, so the real
 * ~/.codemie is never touched. The network is replaced by an injected `fetchImpl`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOW = new Date('2030-06-15T12:00:00Z');
const TODAY = '2030-06-15';
const HOUR = 3_600_000;
const BUNDLED_ROWS = join(__dirname, '..', 'litellm', 'model_prices.json');

type Rows = Record<string, Record<string, unknown>>;

/** A price file that passes the usability rule and shares no model with the bundled copy. */
function makeUsableFile(inputCost = 0.000003): Rows {
  const rows: Rows = {
    sample_spec: { mode: 'chat' },
    'claude-refresh-test-model': { input_cost_per_token: inputCost, output_cost_per_token: inputCost * 5 },
  };
  for (let i = 0; i < 600; i++) {
    rows[`refresh-filler-model-${i}`] = { input_cost_per_token: 0.000001, litellm_provider: 'filler' };
  }
  return rows;
}

const respond = (body: unknown, status = 200): typeof fetch =>
  vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('litellm-prices-refresh', () => {
  let home: string;
  let cacheDir: string;
  let previousHome: string | undefined;
  let previousSwitch: string | undefined;

  const stateFile = (): string => join(cacheDir, 'last-fetch.json');
  const readState = (): Record<string, unknown> => JSON.parse(readFileSync(stateFile(), 'utf-8'));
  const writeState = (state: Record<string, unknown>): void => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(stateFile(), JSON.stringify(state));
  };
  const files = (): string[] => readdirSync(cacheDir).sort();

  const load = async () => {
    vi.resetModules();
    return import('../litellm-prices-refresh.js');
  };

  beforeEach(() => {
    previousHome = process.env.CODEMIE_HOME;
    previousSwitch = process.env.CODEMIE_PRICES_REFRESH;
    delete process.env.CODEMIE_PRICES_REFRESH;
    home = mkdtempSync(join(tmpdir(), 'litellm-refresh-test-'));
    process.env.CODEMIE_HOME = home;
    cacheDir = join(home, 'cache', 'litellm-prices');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    if (previousSwitch === undefined) delete process.env.CODEMIE_PRICES_REFRESH;
    else process.env.CODEMIE_PRICES_REFRESH = previousSwitch;
    rmSync(home, { recursive: true, force: true });
  });

  it('skips the fetch when the last successful fetch is under 24 h old, even with today\'s file present', async () => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, `model_prices.${TODAY}.json`), JSON.stringify(makeUsableFile()));
    writeState({ lastFetchAt: new Date(NOW.getTime() - 23 * HOUR).toISOString() });
    const fetchImpl = respond(makeUsableFile());
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl })).toBe('fresh');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('judges freshness by the recorded fetch time, not by the file name date', async () => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, `model_prices.${TODAY}.json`), JSON.stringify(makeUsableFile()));
    writeState({ lastFetchAt: new Date(NOW.getTime() - 25 * HOUR).toISOString() });
    const fetchImpl = respond(makeUsableFile());
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl })).toBe('updated');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fetches when last-fetch.json is missing or corrupt', async () => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(stateFile(), '{not json');
    const fetchImpl = respond(makeUsableFile());
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl })).toBe('updated');
  });

  it('returns failed and writes no price file for an unusable body', async () => {
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond({ too: 'small' }) })).toBe('failed');
    expect(files().filter((name) => name.startsWith('model_prices.'))).toEqual([]);
  });

  it('returns failed for a non-JSON body, an HTTP error and a network error', async () => {
    const { refreshLiteLlmPrices } = await load();
    const later = (hours: number): Date => new Date(NOW.getTime() + hours * 25 * HOUR);

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond('<html>') })).toBe('failed');
    expect(await refreshLiteLlmPrices({ now: later(1), fetchImpl: respond('x', 503) })).toBe('failed');
    const broken = vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    expect(await refreshLiteLlmPrices({ now: later(2), fetchImpl: broken })).toBe('failed');
  });

  it('writes a valid body atomically as model_prices.<today>.json and prunes to the newest 3 files', async () => {
    mkdirSync(cacheDir, { recursive: true });
    for (const date of ['2030-06-01', '2030-06-05', '2030-06-08', '2030-06-12']) {
      writeFileSync(join(cacheDir, `model_prices.${date}.json`), '{}');
    }
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(makeUsableFile()) })).toBe('updated');

    expect(files()).toEqual([
      'last-fetch.json',
      'model_prices.2030-06-08.json',
      'model_prices.2030-06-12.json',
      `model_prices.${TODAY}.json`,
    ]);
    const written = JSON.parse(readFileSync(join(cacheDir, `model_prices.${TODAY}.json`), 'utf-8')) as Rows;
    expect(written['claude-refresh-test-model'].input_cost_per_token).toBe(0.000003);
    expect(readState().lastFetchAt).toBe(NOW.toISOString());
  });

  it('never leaves a temp file behind', async () => {
    const { refreshLiteLlmPrices } = await load();
    await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(makeUsableFile()) });
    expect(files().filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('returns disabled without fetching when CODEMIE_PRICES_REFRESH=off', async () => {
    process.env.CODEMIE_PRICES_REFRESH = 'off';
    const fetchImpl = respond(makeUsableFile());
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl })).toBe('disabled');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('backs off 1 h, 2 h, 4 h after consecutive failures, capped at 24 h', async () => {
    const { refreshLiteLlmPrices } = await load();
    const bad = respond({ too: 'small' });

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: bad })).toBe('failed');
    expect(readState().nextAttemptAt).toBe(new Date(NOW.getTime() + 1 * HOUR).toISOString());

    const inWindow = respond(makeUsableFile());
    expect(await refreshLiteLlmPrices({ now: new Date(NOW.getTime() + 30 * 60_000), fetchImpl: inWindow })).toBe('fresh');
    expect(inWindow).not.toHaveBeenCalled();

    const second = new Date(NOW.getTime() + 1 * HOUR);
    expect(await refreshLiteLlmPrices({ now: second, fetchImpl: bad })).toBe('failed');
    expect(readState().nextAttemptAt).toBe(new Date(second.getTime() + 2 * HOUR).toISOString());

    const third = new Date(second.getTime() + 2 * HOUR);
    expect(await refreshLiteLlmPrices({ now: third, fetchImpl: bad })).toBe('failed');
    expect(readState().nextAttemptAt).toBe(new Date(third.getTime() + 4 * HOUR).toISOString());

    writeState({ failures: 30, nextAttemptAt: new Date(NOW.getTime() - HOUR).toISOString() });
    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: bad })).toBe('failed');
    expect(readState().nextAttemptAt).toBe(new Date(NOW.getTime() + 24 * HOUR).toISOString());
  });

  it('resets the backoff after a successful fetch', async () => {
    writeState({ failures: 3, nextAttemptAt: new Date(NOW.getTime() - HOUR).toISOString() });
    const { refreshLiteLlmPrices } = await load();

    expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(makeUsableFile()) })).toBe('updated');
    expect(readState().failures).toBeUndefined();
    expect(readState().nextAttemptAt).toBeUndefined();
  });

  describe('startLiteLlmPricesRefresh', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('first runs 60 s after start, then picks up the written file via the recheck', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const fetchMock = respond(makeUsableFile(0.000004));
      vi.stubGlobal('fetch', fetchMock);
      const { startLiteLlmPricesRefresh } = await load();
      const prices = await import('../litellm-prices.js');
      expect(prices.loadLiteLlmPrices().origin).toBe('bundled');

      const stop = startLiteLlmPricesRefresh();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect(prices.loadLiteLlmPrices().origin).toBe('cache');
      stop();
    });

    it('does not run after it was stopped', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const fetchMock = respond(makeUsableFile());
      vi.stubGlobal('fetch', fetchMock);
      const { startLiteLlmPricesRefresh } = await load();

      startLiteLlmPricesRefresh()();
      await vi.advanceTimersByTimeAsync(7 * HOUR);

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('jump guard', () => {
    /** The bundled rows with `count` models' input price multiplied by `factor`, padded to stay usable. */
    function withMovedPrices(count: number, factor: number): Rows {
      const bundled = JSON.parse(readFileSync(BUNDLED_ROWS, 'utf-8')) as Rows;
      const rows: Rows = {};
      let moved = 0;
      for (const [key, row] of Object.entries(bundled)) {
        if (key === 'sample_spec') continue;
        const cost = row.input_cost_per_token;
        if (moved < count && typeof cost === 'number' && cost > 0) {
          rows[key] = { ...row, input_cost_per_token: cost * factor };
          moved++;
        } else {
          rows[key] = row;
        }
      }
      expect(moved).toBe(count);
      return rows;
    }

    it('rejects a file where more than 5 shared models moved by more than x10', async () => {
      const { refreshLiteLlmPrices } = await load();

      expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(withMovedPrices(6, 20)) })).toBe('failed');
      expect(files().filter((name) => name.startsWith('model_prices.'))).toEqual([]);
    });

    it('rejects a drop of more than x10 the same way', async () => {
      const { refreshLiteLlmPrices } = await load();
      expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(withMovedPrices(6, 0.05)) })).toBe('failed');
    });

    it('accepts a file where at most 5 shared models moved', async () => {
      const { refreshLiteLlmPrices } = await load();

      expect(await refreshLiteLlmPrices({ now: NOW, fetchImpl: respond(withMovedPrices(5, 20)) })).toBe('updated');
      expect(files()).toContain(`model_prices.${TODAY}.json`);
    });
  });
});
