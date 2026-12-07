/**
 * scopeViolation(): a proxy-origin record is not compared with the cwd project; its consent coverage still applies,
 * and a consent that cannot be told is `unknown`, never a stop.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceRecord } from '../record-store.js';

type ConsentStatus = typeof import('../consent-store.js').consentStatus;
const mocks = vi.hoisted(() => ({ consentStatus: vi.fn(), real: undefined as ConsentStatus | undefined }));
vi.mock('../consent-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../consent-store.js')>();
  mocks.real = actual.consentStatus;
  return { ...actual, consentStatus: mocks.consentStatus };
});
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js', () => ({ readClaudeAnalyticsPreferences: vi.fn() }));

const { consentInForce, revocationStops, scopeViolation } = await import('../session-scope.js');
const { consentStorePath, resolveConsent } = await import('../consent-store.js');
const { writeAnswer } = await import('../project-consent.js');
const { apiIdentity, ownerHash } = await import('../api-identity.js');
const { connectFolder } = await import('./work-consent-seed.js');

const record = (over: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  schema: 1, created: 0, last_used: 0,
  session_id: 's1', launch_mode: 'native', routed_via_codemie: true, routing_proof: 'proven',
  project: 'P', project_source: 'profile', api_identity: 'https://api', owner_hash: 'a'.repeat(64),
  funding_route: 'subscription', collection_generation: 0, ...over,
});

beforeEach(() => {
  // A test names the verdicts, or its describe routes the read to the real store under its own CodeMie home.
  mocks.consentStatus.mockReset().mockRejectedValue(new Error('consentStatus: no verdict named for this test'));
});

describe('scopeViolation — proxy-origin records', () => {
  it('a proxy record whose folder resolves to another project is not folder_changed', async () => {
    expect(await scopeViolation(record({ po: 'p' }), { cwd: '/other', projectAtCwd: 'epm-cdme', generation: 0 })).toBeUndefined();
  });

  it("a proxy record's consent still has to cover the folder", async () => {
    mocks.consentStatus.mockImplementation(async (_ref: string, _scope: unknown, cwd?: string) => (cwd === undefined ? 'holds' : 'revoked'));
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789' });
    expect(await scopeViolation(r, { cwd: '/uncovered', projectAtCwd: 'epm-cdme', generation: 0 })).toBe('folder_changed');
  });

  it("the consent scope carries the record's project and whether it is the proxy profile's", async () => {
    mocks.consentStatus.mockResolvedValue('holds');
    await scopeViolation(record({ po: 'p', consent_ref: 'abcdef0123456789' }), { cwd: '/repo', projectAtCwd: 'epm-cdme', generation: 0 });
    expect(mocks.consentStatus).toHaveBeenCalledWith('abcdef0123456789', expect.objectContaining({ project: 'P', proxyProject: true }), '/repo');
    mocks.consentStatus.mockClear();
    await scopeViolation(record({ consent_ref: 'abcdef0123456789' }), { cwd: '/repo', projectAtCwd: 'P', generation: 0 });
    expect(mocks.consentStatus).toHaveBeenCalledWith('abcdef0123456789', expect.objectContaining({ proxyProject: false }), '/repo');
  });

  it('a cwd record is still compared with the folder project', async () => {
    expect(await scopeViolation(record(), { cwd: '/other', projectAtCwd: 'epm-cdme', generation: 0 })).toBe('folder_changed');
  });

  it('the generation check still applies to a proxy record', async () => {
    expect(await scopeViolation(record({ po: 'p' }), { projectAtCwd: 'P', generation: 1 })).toBe('generation_changed');
  });
});

describe('scopeViolation — a consent that cannot be told', () => {
  const r = record({ po: 'p', consent_ref: 'abcdef0123456789' });
  const facts = { cwd: '/repo', projectAtCwd: 'epm-cdme', generation: 0 };

  it('is unknown when the read for the folder cannot tell', async () => {
    mocks.consentStatus.mockResolvedValue('unknown');
    expect(await scopeViolation(r, facts)).toBe('unknown');
    expect(mocks.consentStatus).toHaveBeenCalledTimes(1);
  });

  it('is unknown when the folder is not covered and the read without a folder cannot tell', async () => {
    mocks.consentStatus.mockResolvedValueOnce('revoked').mockResolvedValueOnce('unknown');
    expect(await scopeViolation(r, facts)).toBe('unknown');
  });

  it('is consent_revoked only when both reads say revoked', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    expect(await scopeViolation(r, facts)).toBe('consent_revoked');
  });

  it.each([
    ['holds', undefined],
    ['unknown', 'unknown'],
    ['revoked', 'folder_changed'],
  ] as const)('asks the folder again when the read without a folder holds: %s there is %s', async (again, verdict) => {
    // The reads share no snapshot: a yes stored after the first one reads as "holds anywhere".
    mocks.consentStatus.mockResolvedValueOnce('revoked').mockResolvedValueOnce('holds').mockResolvedValueOnce(again);
    expect(await scopeViolation(r, facts)).toBe(verdict);
    expect(mocks.consentStatus).toHaveBeenLastCalledWith('abcdef0123456789', expect.anything(), '/repo');
  });
});

describe('scopeViolation — a frozen folder reference against the real store', () => {
  const own = { owner_hash: ownerHash('user@example.com'), api_identity: apiIdentity('https://codemie.example.com/api'), project: 'Proxy-P' };
  let home: string;
  let work: string;
  let prev: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'scope-'));
    prev = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = join(home, '.codemie');
    work = join(home, 'repo');
    mkdirSync(work);
    mocks.consentStatus.mockImplementation((...args: Parameters<ConsentStatus>) => mocks.real!(...args));
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });

  /** A proxy-profile session that froze the folder consent of its own project, as an older CLI recorded it. */
  const frozen = async (): Promise<EvidenceRecord> => {
    await connectFolder(own, work);
    return record({ ...own, po: 'p', consent_ref: (await resolveConsent(own, work))! });
  };
  const facts = (cwd?: string) => ({ cwd, projectAtCwd: 'epm-cdme', generation: 0 });

  it('with no answer the session holds inside the consented folder and is folder_changed outside it', async () => {
    const r = await frozen();
    expect(await scopeViolation(r, facts(work))).toBeUndefined();
    expect(await scopeViolation(r, facts(join(home, 'elsewhere')))).toBe('folder_changed');
  });

  it('an unreadable store under a yes is unknown, not a stop', async () => {
    const r = await frozen();
    await writeAnswer(own, 'yes');
    writeFileSync(consentStorePath(), 'garbage');
    expect(await scopeViolation(r, facts(work))).toBe('unknown');
  });

  it('a check with no folder is folder_changed before any consent read, an unreadable store included', async () => {
    const r = await frozen();
    expect(await scopeViolation(r, facts())).toBe('folder_changed');
    writeFileSync(consentStorePath(), 'garbage');
    expect(await scopeViolation(r, facts())).toBe('folder_changed');
    expect(mocks.consentStatus).not.toHaveBeenCalled();
  });
});

describe('scopeViolation — an API-key session with a revoked consent (EPMCDME-18447)', () => {
  const facts = { cwd: '/repo', projectAtCwd: 'epm-cdme', generation: 0 };

  it('is no stop: the session goes on with no consent', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789', funding_route: 'api_based' });
    expect(await scopeViolation(r, facts)).toBeUndefined();
  });

  it('a subscription session with the same revoked consent is still consent_revoked', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789', funding_route: 'subscription' });
    expect(await scopeViolation(r, facts)).toBe('consent_revoked');
  });

  it('an API-key session whose consent cannot be told is still unknown', async () => {
    mocks.consentStatus.mockResolvedValueOnce('revoked').mockResolvedValueOnce('unknown');
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789', funding_route: 'api_based' });
    expect(await scopeViolation(r, facts)).toBe('unknown');
  });
});

describe('revocationStops', () => {
  it.each([
    ['api_based', false],
    ['subscription', true],
    ['unknown', true],
    [undefined, true],
  ] as const)('funding_route %s: %s', (route, stops) => {
    expect(revocationStops({ funding_route: route as EvidenceRecord['funding_route'] })).toBe(stops);
  });
});

describe('consentInForce', () => {
  it('is false with no consent, without reading the store', async () => {
    expect(await consentInForce(record({ funding_route: 'api_based' }))).toBe(false);
    expect(await consentInForce(record())).toBe(false);
    expect(mocks.consentStatus).not.toHaveBeenCalled();
  });

  it("is true for a subscription session's consent without reading it (the send guard stops a revoked one)", async () => {
    expect(await consentInForce(record({ consent_ref: 'abcdef0123456789' }))).toBe(true);
    expect(mocks.consentStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['holds', true],
    ['revoked', false],
    ['unknown', 'unknown'],
  ] as const)("reads an API-key session's consent: %s is %s", async (status, inForce) => {
    mocks.consentStatus.mockResolvedValue(status);
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789', funding_route: 'api_based' });
    expect(await consentInForce(r)).toBe(inForce);
    expect(mocks.consentStatus).toHaveBeenCalledWith(
      'abcdef0123456789',
      { owner_hash: r.owner_hash, api_identity: r.api_identity, project: 'P', proxyProject: true }
    );
  });
});
