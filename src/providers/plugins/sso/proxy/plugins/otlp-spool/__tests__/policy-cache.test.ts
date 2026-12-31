import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getPolicyState, refreshPolicy, namespaceKey, BACKOFF_MS, POLICY_USABLE_MS, LEGACY_REPROBE_MS, POLICY_PATH,
  type NamespaceId,
} from '../policy-cache.js';
import { evidenceDir } from '@/agents/core/evidence/record-store.js';
import { CLI_ANALYTICS_BASE } from '../../../../sso.http-client.js';

const ROUTE_BASE = `https://a.example.com/api${CLI_ANALYTICS_BASE}`;

// Lets one test land a concurrent save between a refresh's own save and its readback; inert otherwise.
const concurrentSave = vi.hoisted(() => ({ laterBy: 0 }));
vi.mock('@/agents/core/evidence/record-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/core/evidence/record-store.js')>();
  return {
    ...actual,
    atomicReplace: async (path: string, data: string): Promise<void> => {
      await actual.atomicReplace(path, data);
      if (concurrentSave.laterBy > 0) {
        const later = Date.now() + concurrentSave.laterBy;
        concurrentSave.laterBy = 0;
        vi.setSystemTime(later);
        await actual.atomicReplace(path, JSON.stringify({ ...JSON.parse(data), fetchedAt: later }));
      }
    },
  };
});

const ns: NamespaceId = { api_identity: 'https://a.example.com/api', owner_hash: 'b'.repeat(64) };
const auth = { Cookie: 'x=fabricated' };
const T0 = 1_800_000_000_000;
let home: string;
let saved: string | undefined;

const json = (status: number, body: unknown, ct = 'application/json') =>
  (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': ct } })) as unknown as typeof fetch;
const okFetch = json(200, { organizations: ['Org A'], version: 'v1' });
const run = (fetchImpl: typeof fetch, now: number, id = ns, headers: Record<string, string> | null = auth, force = false) =>
  refreshPolicy(id, { routeBase: ROUTE_BASE, headers, fetchImpl, now, force });

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pol-')); saved = process.env.CODEMIE_HOME; process.env.CODEMIE_HOME = home; });
afterEach(() => { if (saved === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = saved; rmSync(home, { recursive: true, force: true }); });

describe('policy-cache', () => {
  it('200 valid => evidence + usable policy for 24h, then unusable but still evidence', async () => {
    let url = '';
    const f = (async (u: string) => { url = u; return okFetch(u); }) as unknown as typeof fetch;
    const s = await run(f, T0);
    expect(url).toBe(`https://a.example.com/api${POLICY_PATH}`);
    expect(s).toMatchObject({ capability: 'evidence', usable: true, policy: { version: 'v1' } });
    expect((await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS - 1 })).usable).toBe(true);
    const old = await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS });
    expect(old).toMatchObject({ usable: false, policy: null, capability: 'evidence', refreshDue: true });
  });

  it('authed 404 => legacy, re-probe after 1h recovers to evidence', async () => {
    const s = await run(json(404, 'nf'), T0);
    expect(s).toMatchObject({ capability: 'legacy', usable: false });
    // within the hour: not due, and refresh does not even fetch
    let calls = 0;
    const counting = (async (u: string) => { calls++; return okFetch(u); }) as unknown as typeof fetch;
    expect((await getPolicyState(ns, { now: T0 + LEGACY_REPROBE_MS - 1 })).refreshDue).toBe(false);
    await run(counting, T0 + LEGACY_REPROBE_MS - 1);
    expect(calls).toBe(0);
    expect((await getPolicyState(ns, { now: T0 + LEGACY_REPROBE_MS })).refreshDue).toBe(true);
    const r = await run(counting, T0 + LEGACY_REPROBE_MS);
    expect(r).toMatchObject({ capability: 'evidence', usable: true });
  });

  it.each([
    ['401', json(401, '{}')], ['403', json(403, '{}')], ['302', json(302, '')], ['500', json(500, '{}')],
    ['503', json(503, '{}')], ['html 200', json(200, '<html>login</html>', 'text/html')],
    ['bad shape', json(200, { organizations: 'x' })], ['oversize', json(200, 'x'.repeat(300_000))],
    ['timeout', (async () => { throw new DOMException('t', 'TimeoutError'); }) as unknown as typeof fetch],
  ])('%s never becomes legacy; backoff 5 min', async (_n, f) => {
    const s = await run(f, T0);
    expect(s.capability).toBe('unknown');
    expect(s.usable).toBe(false);
    expect(s.backoffUntil).toBe(T0 + BACKOFF_MS);
    expect(s.refreshDue).toBe(false);
    expect((await getPolicyState(ns, { now: T0 + BACKOFF_MS })).refreshDue).toBe(true);
  });

  it('unauthenticated 404 is unknown, not legacy', async () => {
    expect((await run(json(404, 'nf'), T0, ns, null)).capability).toBe('unknown');
  });

  it('previous evidence stays evidence (and policy) through unknown outcomes', async () => {
    await run(okFetch, T0);
    const s = await run(json(500, '{}'), T0 + 1000, ns, auth, true);
    expect(s).toMatchObject({ capability: 'evidence', usable: true });
  });

  it('backoff skips fetching unless forced', async () => {
    await run(json(500, '{}'), T0);
    let calls = 0;
    const f = (async (u: string) => { calls++; return okFetch(u); }) as unknown as typeof fetch;
    await run(f, T0 + 1000);
    expect(calls).toBe(0);
    await run(f, T0 + 1000, ns, auth, true);
    expect(calls).toBe(1);
  });

  it('namespaces share nothing (two base paths, owners, profiles); identity mismatch is ignored', async () => {
    await run(okFetch, T0);
    const other = { ...ns, api_identity: 'https://a.example.com/other' };
    expect(await getPolicyState(other, { now: T0 })).toMatchObject({ usable: false, capability: 'unknown' });
    expect((await getPolicyState({ ...ns, owner_hash: 'c'.repeat(64) }, { now: T0 })).usable).toBe(false);
    expect((await getPolicyState({ ...ns, profile: 'p2' }, { now: T0 })).usable).toBe(false);
    expect(namespaceKey(ns)).not.toBe(namespaceKey(other));
    const legacyOther = await run(json(404, 'nf'), T0, other);
    expect(legacyOther.capability).toBe('legacy');
    expect((await getPolicyState(ns, { now: T0 })).capability).toBe('evidence');
    // a file placed under ns's name with another identity is ignored
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(evidenceDir(), `${namespaceKey(ns)}.policy.json`),
      JSON.stringify({ schema: 1, api_identity: 'https://evil', owner_hash: ns.owner_hash, capability: 'legacy' }));
    expect((await getPolicyState(ns, { now: T0 })).capability).toBe('unknown');
  });

  it('IR-CLI001 sibling: the policy body read is genuinely bounded (no content-length, chunked) and a failing read is unknown', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let reads = 0;
    const endless = (async () => ({
      status: 200, headers: new Headers(),
      body: { getReader: () => ({ read: async () => { reads++; return { done: false, value: chunk }; }, cancel: async () => undefined }) },
    })) as unknown as typeof fetch;
    expect((await run(endless, T0)).capability).toBe('unknown');
    expect(reads).toBeLessThanOrEqual(5); // stopped near the 256 KiB cap, not read forever
    const broken = (async () => ({
      status: 200, headers: new Headers(),
      body: { getReader: () => ({ read: async () => { throw new Error('reset'); } }) },
    })) as unknown as typeof fetch;
    expect((await run(broken, T0 + 1, ns, auth, true)).capability).toBe('unknown');
  });

  it('stores no credentials or org names beyond the policy file', async () => {
    await run(okFetch, T0);
    const { readFileSync } = await import('node:fs');
    const f = readdirSync(evidenceDir()).find((n) => n.endsWith('.policy.json'))!;
    expect(readFileSync(join(evidenceDir(), f), 'utf-8')).not.toContain('fabricated');
  });

  it.each([[false], [true]])(
    'a concurrent refresh saving a later fetchedAt is still usable (needContract=%s)',
    async (needContract) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      try {
        concurrentSave.laterBy = 1000;
        const f = json(200, { organizations: [], version: 'v1', publication_contracts: ['1'] });
        const s = await refreshPolicy(ns, { routeBase: ROUTE_BASE, headers: auth, fetchImpl: f, needContract });
        expect(s).toMatchObject({ usable: true, capability: 'evidence', policy: { version: 'v1' } });
        // a file stamped later than the caller's clock stays unusable for an injected earlier now
        expect((await getPolicyState(ns, { now: T0 })).usable).toBe(false);
      } finally {
        concurrentSave.laterBy = 0;
        vi.useRealTimers();
      }
    }
  );

  it.each([[false], [true]])(
    'overlapping cold-cache refreshes with no injected now all return a usable policy (needContract=%s)',
    async (needContract) => {
      const count = 6;
      const step = 15;
      const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      // Later callers start later (later clock) but answer sooner, so every save lands at about the same moment.
      const delayed = (ms: number) => (async () => {
        await sleep(ms);
        return new Response(JSON.stringify({ organizations: [], version: 'v1', publication_contracts: ['1'] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;
      const calls = Array.from({ length: count }, async (_v, i) => {
        await sleep(i * step);
        return refreshPolicy(ns, { routeBase: ROUTE_BASE, headers: auth, fetchImpl: delayed((count - i) * step), needContract });
      });
      const states = await Promise.all(calls);
      for (const s of states) expect(s).toMatchObject({ usable: true, capability: 'evidence' });
    }
  );

  describe('organization_encodings advertisement (CR-011)', () => {
    it('is cached with the usable policy of the same namespace and dies with it at expiry', async () => {
      await run(json(200, { organizations: ['Org A'], version: 'v1', organization_encodings: ['utf8-b64u.v1'] }), T0);
      expect((await getPolicyState(ns, { now: T0 + 1 })).policy?.organization_encodings).toEqual(['utf8-b64u.v1']);
      expect((await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS })).policy).toBeNull();
      const other: NamespaceId = { ...ns, owner_hash: 'c'.repeat(64) };
      expect((await getPolicyState(other, { now: T0 + 1 })).policy).toBeNull();
    });

    it.each([['absent', undefined], ['not an array', 'utf8-b64u.v1'], ['non-string entries', [1, null]], ['empty', []]])(
      '%s => nothing advertised, policy still valid (old backend unchanged)',
      async (_n, value) => {
        const body: Record<string, unknown> = { organizations: ['Org A'], version: 'v1' };
        if (value !== undefined) body.organization_encodings = value;
        const s = await run(json(200, body), T0);
        expect(s).toMatchObject({ usable: true, policy: { version: 'v1' } });
        expect(s.policy?.organization_encodings).toBeUndefined();
      }
    );
  });
});

describe('policy-cache publication contracts', () => {
  const withList = json(200, { organizations: ['Org A'], version: 'v1', publication_contracts: ['1'] });
  const opts = (now: number, fetchImpl: typeof fetch) => ({ routeBase: ROUTE_BASE, headers: auth, fetchImpl, now, needContract: true });

  it('no list: one refresh, then backoff holds; never advertised', async () => {
    let calls = 0;
    const f = (async (u: string) => { calls++; return okFetch(u); }) as unknown as typeof fetch;
    const s = await refreshPolicy(ns, opts(T0, f));
    expect(s.publicationContracts).toBeUndefined();
    expect(s.refreshDue).toBe(false); // under the 5 min backoff, even though a list is missing
    await refreshPolicy(ns, opts(T0 + 1000, f));
    expect(calls).toBe(1);
    expect((await getPolicyState(ns, { now: T0 + BACKOFF_MS + 1, needContract: true })).refreshDue).toBe(true);
    expect((await getPolicyState(ns, { now: T0 + BACKOFF_MS + 1 })).refreshDue).toBe(false); // legacy callers unaffected
  });

  it('a usable cached policy lacking the list is refresh-due after backoff, and an upgraded backend is picked up', async () => {
    await refreshPolicy(ns, opts(T0, okFetch));
    const s = await refreshPolicy(ns, opts(T0 + BACKOFF_MS + 1, withList));
    expect(s.publicationContracts).toEqual(['1']);
    expect(s.refreshDue).toBe(false);
  });

  it('an expired policy still informs the hold decision with its list but is not usable', async () => {
    await refreshPolicy(ns, opts(T0, withList));
    const old = await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS + 1, needContract: true });
    expect(old).toMatchObject({ usable: false, policy: null, publicationContracts: ['1'] });
  });

  it('an expired policy still exposes its organization encodings, and a policy without any exposes none', async () => {
    const withEncodings = json(200, { organizations: ['Org A'], version: 'v1', organization_encodings: ['utf8-b64u.v1'] });
    await refreshPolicy(ns, opts(T0, withEncodings));
    const old = await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS + 1 });
    expect(old).toMatchObject({ usable: false, policy: null, organizationEncodings: ['utf8-b64u.v1'] });

    await refreshPolicy(ns, opts(T0 + POLICY_USABLE_MS + 2, okFetch));
    const fresh = await getPolicyState(ns, { now: T0 + POLICY_USABLE_MS + 3 });
    expect(fresh.organizationEncodings).toBeUndefined();
  });

  it('a malformed list is treated as none advertised', async () => {
    const s = await refreshPolicy(ns, opts(T0, json(200, { organizations: [], version: 'v', publication_contracts: 'yes' })));
    expect(s.publicationContracts).toBeUndefined();
  });
});
