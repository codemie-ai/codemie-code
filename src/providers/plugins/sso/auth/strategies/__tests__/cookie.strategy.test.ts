/**
 * The login-time cookie check of the cookie strategy, over the real user-info read with the HTTP client mocked.
 * @group unit
 */
import { describe, expect, it, vi } from 'vitest';

const { getRaw } = vi.hoisted(() => ({ getRaw: vi.fn() }));
vi.mock('@/providers/core/base/http-client.js', () => ({
  HTTPClient: class {
    getRaw = getRaw;
  },
}));

const { cookieStrategy } = await import('../cookie.strategy.js');

const record = { cookies: { session: 'c' }, apiUrl: 'https://work.example.com/code-assistant-api' };

describe('cookieStrategy.isAccepted', () => {
  it.each([
    ['a user record', JSON.stringify({ email: 'u@example.com' }), true],
    ['a null body, no user record', 'null', false],
    ['an array body, no user record', '[]', false],
  ])('a 2xx answer with %s: accepted = %s', async (_label, data, accepted) => {
    getRaw.mockResolvedValue({ statusCode: 200, statusMessage: 'OK', data });

    expect(await cookieStrategy.isAccepted(record)).toBe(accepted);
  });
});
