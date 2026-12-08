import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
const refresh = vi.hoisted(() => ({ fail: false }));

vi.mock('@/utils/litellm-prices-refresh.js', () => ({
  refreshLiteLlmPrices: vi.fn(async (opts: { timeoutMs?: number }) => {
    calls.push(`refresh:${opts.timeoutMs}`);
    if (refresh.fail) throw new Error('network down');
    return 'updated';
  }),
}));
vi.mock('@/utils/litellm-prices.js', () => ({
  recheckLiteLlmPrices: vi.fn(() => {
    calls.push('recheck');
  }),
}));

const { withFreshPrices } = await import('../price-refresh.js');

describe('withFreshPrices', () => {
  beforeEach(() => {
    calls.length = 0;
    refresh.fail = false;
  });

  it('refreshes (3 s budget) and re-checks the price file before running the action with its arguments', async () => {
    const action = vi.fn((a: string, b: number) => {
      calls.push(`action:${a}:${b}`);
      return 'done';
    });

    await expect(withFreshPrices(action)('opts', 7)).resolves.toBe('done');

    expect(calls).toEqual(['refresh:3000', 'recheck', 'action:opts:7']);
  });

  it('still runs the action when the refresh throws', async () => {
    refresh.fail = true;
    const action = vi.fn(() => {
      calls.push('action');
    });

    await withFreshPrices(action)();

    expect(calls).toEqual(['refresh:3000', 'action']);
  });
});
