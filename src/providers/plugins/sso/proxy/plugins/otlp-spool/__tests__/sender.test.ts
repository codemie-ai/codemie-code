/**
 * The login sender: the one object the forwarder, policy fetch and tick take in place of raw credentials.
 * @group unit
 */
import { describe, expect, it, vi } from 'vitest';
import { toSSOAuth } from '../../../../auth/selection.js';
import type { SSOAuth } from '../../../../auth/types.js';
import { CLI_ANALYTICS_BASE } from '../../../../sso.http-client.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const login: SSOAuth = toSSOAuth(
  { type: 'cookie', record: { cookies: { session: 'c' }, apiUrl: 'https://own.example.com/api', email: 'a@example.com' } } as Parameters<typeof toSSOAuth>[0],
  'https://own.example.com/api'
);

describe('loginSender', () => {
  it('is a login sender that marks credentials stale on auth failure', async () => {
    const { loginSender } = await import('../sender.js');
    const s = loginSender(login, 'seg-1');
    expect(s.kind).toBe('login');
    expect(s.onAuthFailure).toBe('stale');
    expect(s.segment).toBe('seg-1');
    expect(s.credentials).toBe(login);
  });

  it('sends the credentials auth headers', async () => {
    const { loginSender } = await import('../sender.js');
    const { authHeadersFor } = await import('../classification.js');
    expect(loginSender(login, undefined).headers()).toEqual(authHeadersFor(login));
  });

  it('exposes the credentials evidence identity', async () => {
    const { loginSender } = await import('../sender.js');
    const { forwarderIdentity } = await import('../spool-evidence.js');
    expect(loginSender(login, undefined).identity).toEqual(forwarderIdentity(login));
  });

  it('builds its route base from the resolved api base plus the CLI analytics base', async () => {
    const { loginSender } = await import('../sender.js');
    const endpoint = { baseUrl: 'https://own.example.com/api', identity: null };
    expect(loginSender(login, undefined).routeBase(endpoint)).toBe(`https://own.example.com/api${CLI_ANALYTICS_BASE}`);
  });

  it('ignores trailing slashes on the api base', async () => {
    const { loginSender } = await import('../sender.js');
    const endpoint = { baseUrl: 'https://own.example.com/api//', identity: null };
    expect(loginSender(login, undefined).routeBase(endpoint)).toBe(`https://own.example.com/api${CLI_ANALYTICS_BASE}`);
  });
});
