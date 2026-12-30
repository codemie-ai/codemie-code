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

describe('ingestSender', () => {
  const record = { ingestUrl: 'https://ingest.example.com/cli-analytics/', receiverAssignsOwner: true, savedAt: 1 };

  it('is an ingest sender that retries on auth failure and holds no credentials', async () => {
    const { ingestSender } = await import('../sender.js');
    const s = await ingestSender(record);
    expect(s.kind).toBe('ingest');
    expect(s.onAuthFailure).toBe('retry');
    expect(s.credentials).toBeUndefined();
  });

  it('spools in the segment bound to ingest URL (preserving interior slashes), header names, project, and receiverAssignsOwner while surviving credential rotation', async () => {
    const { ingestSender } = await import('../sender.js');
    const { ingestSpoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    expect((await ingestSender(record)).segment).toBe(ingestSpoolSegment(record));

    // Reconnecting with different header sets, project, receiverAssignsOwner, or interior path slashes isolates into a distinct segment.
    const base = ingestSender({ ...record, project: 'proj-a', ingestHeaders: { Authorization: 'Bearer token-1', 'X-Org': 'a' } }).segment;
    expect(ingestSender({ ...record, project: 'proj-a', ingestHeaders: { Authorization: 'Bearer token-1' } }).segment).not.toBe(base);
    expect(ingestSender({ ...record, project: 'proj-b', ingestHeaders: { Authorization: 'Bearer token-1', 'X-Org': 'a' } }).segment).not.toBe(base);
    expect(ingestSender({ ...record, project: 'proj-a', receiverAssignsOwner: false, ingestHeaders: { Authorization: 'Bearer token-1', 'X-Org': 'a' } }).segment).not.toBe(base);
    expect(
      ingestSender({
        ...record,
        ingestUrl: 'https://ingest.example.com//cli-analytics',
        project: 'proj-a',
        ingestHeaders: { Authorization: 'Bearer token-1', 'X-Org': 'a' },
      }).segment
    ).not.toBe(base);
    expect(
      ingestSender({
        ...record,
        ingestUrl: 'https://ingest.example.com/a//b',
        project: 'proj-a',
      }).segment
    ).not.toBe(
      ingestSender({
        ...record,
        ingestUrl: 'https://ingest.example.com/a/b',
        project: 'proj-a',
      }).segment
    );

    // Rotating an expiring credential value (same header names, URL, project, owner mode) resolves to the SAME segment,
    // as does varying header order/case, URL host case/default port/trailing slashes, flushIntervalSeconds, consent, or savedAt.
    expect(
      ingestSender({
        ingestUrl: 'https://INGEST.example.com:443/cli-analytics///',
        project: ' Proj-A ',
        receiverAssignsOwner: true,
        ingestHeaders: { 'x-org': 'rotated-org-token', authorization: 'Bearer rotated-token-2' },
        flushIntervalSeconds: 15,
        consent: 'yes',
        savedAt: 999,
      }).segment
    ).toBe(base);

    // Raw header values never appear in the segment name.
    expect(base).toMatch(/^dest-[0-9a-f]{32}$/);
    expect(base).not.toContain('token-1');
  });

  it('has the receiver identity when the receiver assigns the owner, none otherwise', async () => {
    const { ingestSender } = await import('../sender.js');
    const { RECEIVER_OWNER_HASH, apiIdentity } = await import('@/agents/core/evidence/api-identity.js');
    expect((await ingestSender(record)).identity).toEqual({ api_identity: apiIdentity(record.ingestUrl), owner_hash: RECEIVER_OWNER_HASH });
    expect((await ingestSender({ ...record, receiverAssignsOwner: false })).identity).toBeNull();
  });

  it('routes to the ingest URL without a trailing slash, whatever endpoint it is given', async () => {
    const { ingestSender } = await import('../sender.js');
    const s = await ingestSender(record);
    expect(s.routeBase()).toBe('https://ingest.example.com/cli-analytics');
    expect(s.routeBase({ baseUrl: 'https://other.example.com' })).toBe('https://ingest.example.com/cli-analytics');
  });

  it('sends the client headers of the login path and no identity header', async () => {
    const { ingestSender, loginSender } = await import('../sender.js');
    const headers = (await ingestSender(record)).headers();
    const { authorization, cookie, ...client } = loginSender(login, undefined).headers();
    expect(authorization ?? cookie).toBeDefined();
    expect(headers).toEqual(client);
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['authorization']));
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('x-codemie-project');
  });

  it('without ingest headers the headers are exactly the client headers, as a fresh object each call', async () => {
    const { ingestSender } = await import('../sender.js');
    const { clientHeaders } = await import('@/providers/core/codemie-auth-helpers.js');
    const s = await ingestSender(record);
    expect(s.headers()).toEqual(clientHeaders());
    expect(s.headers()).not.toBe(s.headers());
    expect((await ingestSender({ ...record, ingestHeaders: {} })).headers()).toEqual(clientHeaders());
  });

  it('adds the record ingest headers to the client headers', async () => {
    const { ingestSender } = await import('../sender.js');
    const { clientHeaders } = await import('@/providers/core/codemie-auth-helpers.js');
    const s = await ingestSender({ ...record, ingestHeaders: { Authorization: 'Bearer placeholder' } });
    expect(s.headers()).toEqual({ ...clientHeaders(), Authorization: 'Bearer placeholder' });
    // a caller that mutates what it got does not change the next request
    s.headers().Authorization = 'changed';
    expect(s.headers().Authorization).toBe('Bearer placeholder');
  });
});

describe('polymorphic Sender methods (AR-13)', () => {
  const record = { ingestUrl: 'https://ingest.example.com/cli-analytics/', receiverAssignsOwner: true, project: 'codeminions', consent: 'yes' as const, savedAt: 1 };

  it('boundProjectAccepted enforces case-insensitive equality on login and accepts any reported project on ingest', async () => {
    const { ingestSender, loginSender } = await import('../sender.js');
    const loginS = loginSender(login, undefined);
    const ingestS = ingestSender(record);

    expect(loginS.boundProjectAccepted('TeamA', 'teama')).toBe(true);
    expect(loginS.boundProjectAccepted('TeamB', 'teama')).toBe(false);
    expect(ingestS.boundProjectAccepted('ActualProject', 'codeminions')).toBe(true);
  });

  it('prepareAttributionHeaders passes through on login and strips project headers + ensures session id on ingest', async () => {
    const { ingestSender, loginSender } = await import('../sender.js');
    const loginS = loginSender(login, undefined);
    const ingestS = ingestSender(record);
    const input = {
      'X-CodeMie-Project': 'p',
      'X-CodeMie-Project-Source': 'profile',
      'X-CodeMie-Publication-Contract': '1',
    };

    expect(loginS.prepareAttributionHeaders(input, 'sess-1')).toEqual(input);
    expect(ingestS.prepareAttributionHeaders(input, 'sess-1')).toEqual({
      'X-CodeMie-Publication-Contract': '1',
      'X-CodeMie-Session-Id': 'sess-1',
    });
  });

  it('isStale is always false for ingestSender', async () => {
    const { ingestSender } = await import('../sender.js');
    expect(ingestSender(record).isStale()).toBe(false);
  });
});
