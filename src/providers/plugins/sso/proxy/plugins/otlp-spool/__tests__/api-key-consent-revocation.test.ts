/**
 * EPMCDME-18447: a revoked consent does not stop a session paid with an API key (`api_based`: `codemie-claude` routed
 * through CodeMie, or plain `claude` with a work key). It needs no consent, so it is sent without a consent claim.
 * A subscription session is still stopped.
 * Seams: the consent store's status read, the stop marker and the evidence record read.
 * @group unit
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceRecord } from '@/agents/core/evidence/record-store.js';

const mocks = vi.hoisted(() => ({
  consentStatus: vi.fn(),
  isStopped: vi.fn(),
  writeStop: vi.fn(),
  stopIntentPending: vi.fn(),
  readPrefs: vi.fn(),
  readRecord: vi.fn(),
  lookupConsent: vi.fn(),
  publicationMode: vi.fn(),
  getPolicyState: vi.fn(),
}));

vi.mock('@/agents/core/evidence/consent-store.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  consentStatus: mocks.consentStatus,
  lookupConsent: mocks.lookupConsent,
}));
vi.mock('@/agents/core/evidence/stop-marker.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isStopped: mocks.isStopped,
  writeStop: mocks.writeStop,
}));
vi.mock('../stop-intent.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stopIntentPending: mocks.stopIntentPending,
}));
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js', () => ({ readClaudeAnalyticsPreferences: mocks.readPrefs }));
vi.mock('@/agents/core/evidence/record-store.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRecord: mocks.readRecord,
}));
vi.mock('../publication-mode.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  publicationMode: mocks.publicationMode,
}));
vi.mock('../policy-cache.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPolicyState: mocks.getPolicyState,
}));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { evidenceContext, sendGuard } = await import('../evidence-send.js');
const { classifySession } = await import('../classification.js');
const { consentHoldReleaser } = await import('../consent-hold-releaser.js');

// Every store read or write is mocked; a stray one still lands in a throwaway CodeMie home, never the real one.
const priorHome = process.env.CODEMIE_HOME;
let home = '';
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'api-key-revocation-'));
  process.env.CODEMIE_HOME = home;
});
afterAll(() => {
  if (priorHome === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
});

const CONSENT_REF = '0123456789abcdef';
const KEY = 'k';

const record = (over: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  schema: 1, created: 0, last_used: 0,
  session_id: 's1', launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
  project: 'Work', project_source: 'profile', api_identity: 'https://api', owner_hash: 'a'.repeat(64),
  funding_route: 'api_based', collection_generation: 0, consent_ref: CONSENT_REF, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.consentStatus.mockRejectedValue(new Error('consentStatus: no status named for this test'));
  mocks.isStopped.mockResolvedValue(false);
  mocks.writeStop.mockResolvedValue(undefined);
  mocks.stopIntentPending.mockResolvedValue(false);
  mocks.readPrefs.mockResolvedValue({ kind: 'ok', value: { collectionGeneration: 0 } });
  mocks.lookupConsent.mockRejectedValue(new Error('lookupConsent: a record with a consent must not look one up'));
});

describe('sendGuard — a revoked consent', () => {
  it('lets an API-key session send and writes no stop marker', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    expect(await sendGuard(KEY, record())).toBe(true);
    expect(mocks.writeStop).not.toHaveBeenCalled();
  });

  it('stops a subscription session with consent_revoked', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    expect(await sendGuard(KEY, record({ funding_route: 'subscription' }))).toBe(false);
    expect(mocks.writeStop).toHaveBeenCalledWith(KEY, 'consent_revoked', 's1');
  });

  it('sends nothing and writes no marker for an API-key session while the consent cannot be told', async () => {
    mocks.consentStatus.mockResolvedValue('unknown');
    expect(await sendGuard(KEY, record())).toBe(false);
    expect(mocks.writeStop).not.toHaveBeenCalled();
  });
});

describe('classifySession — an API-key session whose consent was revoked', () => {
  beforeEach(() => {
    mocks.consentStatus.mockResolvedValue('revoked');
  });

  it.each([true, false])('a session outside CodeMie is sent as unknown (policy usable: %s)', async (policyUsable) => {
    expect(await classifySession(record(), policyUsable)).toEqual({ action: 'send', result: 'unknown' });
  });

  it('a session routed through CodeMie is sent', async () => {
    expect(await classifySession(record({ routed_via_codemie: true }), true)).toEqual({ action: 'send', result: 'codemie' });
  });

  it('is held classification_unresolved while the consent store cannot be read', async () => {
    mocks.consentStatus.mockResolvedValue('unknown');
    expect(await classifySession(record(), true))
      .toEqual({ action: 'hold', reason: 'classification_unresolved' });
  });

  it("does not read a subscription session's consent (the send guard stops a revoked one)", async () => {
    expect(await classifySession(record({ funding_route: 'subscription' }), true))
      .toEqual({ action: 'send', result: 'unknown' });
    expect(mocks.consentStatus).not.toHaveBeenCalled();
  });
});

describe('consentHoldReleaser — a record that froze a consent', () => {
  const ctx = { sessionId: 's1', key: KEY, identity: { api_identity: 'https://api', owner_hash: 'a'.repeat(64) } };

  it.each([
    ['revoked', { outcome: 'kept', detail: 'no_consent' }],
    ['holds', { outcome: 'released' }],
    ['unknown', { outcome: 'unavailable' }],
  ] as const)('an API-key session whose consent is %s', async (status, verdict) => {
    mocks.readRecord.mockResolvedValue({ kind: 'existing', record: record() });
    mocks.consentStatus.mockResolvedValue(status);
    expect(await consentHoldReleaser.check(ctx)).toEqual({ ...verdict, project: 'Work' });
    expect(await consentHoldReleaser.release(ctx)).toEqual(verdict);
  });

  it('a subscription session is released without reading its consent', async () => {
    mocks.readRecord.mockResolvedValue({ kind: 'existing', record: record({ funding_route: 'subscription' }) });
    expect(await consentHoldReleaser.release(ctx)).toEqual({ outcome: 'released' });
    expect(mocks.consentStatus).not.toHaveBeenCalled();
  });
});

describe('evidenceContext — the consent claim of a contract send', () => {
  const endpoint = { baseUrl: 'https://api', identity: { api_identity: 'https://api', owner_hash: 'a'.repeat(64) } } as never;
  const decided = 'unknown' as const;

  beforeEach(() => {
    mocks.publicationMode.mockResolvedValue('contract');
    mocks.getPolicyState.mockResolvedValue({ policy: null, capability: 'unknown' });
  });

  it('claims no consent for an API-key session whose consent was revoked', async () => {
    mocks.consentStatus.mockResolvedValue('revoked');
    mocks.readRecord.mockResolvedValue({ kind: 'existing', record: record() });
    const ctx = await evidenceContext('s1', 'https://api', {} as never, endpoint, decided);
    expect(ctx?.newContract).toBe(true);
    expect(ctx?.consent).toBe(false);
  });

  it('claims consent for an API-key session whose consent holds', async () => {
    mocks.consentStatus.mockResolvedValue('holds');
    mocks.readRecord.mockResolvedValue({ kind: 'existing', record: record() });
    const ctx = await evidenceContext('s1', 'https://api', {} as never, endpoint, decided);
    expect(ctx?.consent).toBe(true);
  });
});
