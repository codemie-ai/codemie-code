import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evidenceHeaders, sendGuard, type EvidenceContext } from '../evidence-send.js';
import { buildAttributionHeaders } from '../../header-injection.plugin.js';
import { stripAnalyticsOnlyHeaders } from '@/agents/core/evidence/publication-contract.js';
import { consentStorePath, resolveConsent, disconnectFolder } from '@/agents/core/evidence/consent-store.js';
import { writeAnswer } from '@/agents/core/evidence/project-consent.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { connectFolder } from '@/agents/core/evidence/__tests__/work-consent-seed.js';
import { isStopped, writeStop } from '@/agents/core/evidence/stop-marker.js';
import { evidenceDir, recordKey, stopFileName, type EvidenceRecord } from '@/agents/core/evidence/record-store.js';

let home: string;
let prev: string | undefined;
const owner = 'o'.repeat(64);
const api = 'https://api.example.com';
const rec = (over: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  schema: 1, created: 1, last_used: 1, session_id: 's1', launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
  project: 'proj', project_source: 'none', api_identity: api, owner_hash: owner, funding_route: 'subscription', collection_generation: 0, ...over,
});
const ctx = (record: EvidenceRecord, over: Partial<EvidenceContext> = {}): EvidenceContext => ({
  key: recordKey(api, owner, record.session_id), record, ns: { api_identity: api, owner_hash: owner }, baseUrl: api,
  credentials: {} as never, result: { class: 'personal', status: 'determinate', basis: 'org_no_match', policy_version: 'v1' },
  newContract: true, consent: false, ...over,
});

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'wire-')); prev = process.env.CODEMIE_HOME; process.env.CODEMIE_HOME = join(home, '.codemie'); mkdirSync(join(home, 'repo'), { recursive: true }); });
afterEach(() => { if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev; rmSync(home, { recursive: true, force: true }); });

describe('publication headers', () => {
  it('contract and funding on every new-contract request, each once; consent only when held and project present', () => {
    const h = evidenceHeaders('s1', ctx(rec()));
    expect(h['X-CodeMie-Publication-Contract']).toBe('1');
    expect(h['X-CodeMie-Funding-Route']).toBe('subscription');
    expect(h['X-CodeMie-Work-Consent']).toBeUndefined();
    const c = evidenceHeaders('s1', ctx(rec({ consent_ref: 'abcdef0123456789' }), { consent: true }));
    expect(c['X-CodeMie-Work-Consent']).toBe('explicit-folder');
    const names = Object.keys(c).map((n) => n.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    const blank = buildAttributionHeaders({ destination: 'analytics', sessionId: 's', routedViaCodemie: false, subscriptionType: 'personal',
      routingUnproven: false, projectSource: 'none', contract: { fundingRoute: 'unknown', consent: true } }).headers;
    expect(blank['X-CodeMie-Work-Consent']).toBeUndefined();
  });

  it('a legacy-recorded session carries none of the new headers', () => {
    const h = evidenceHeaders('s1', ctx(rec({ funding_route: undefined }), { newContract: false }));
    expect(Object.keys(h).filter((n) => /contract|funding|consent/i.test(n))).toEqual([]);
  });

  it('model requests lose analytics-only headers in any case; unrelated ones stay', () => {
    const headers: Record<string, string> = { 'x-codemie-work-consent': 'explicit-folder', 'X-CODEMIE-FUNDING-ROUTE': 'api_based', 'X-CodeMie-Publication-Contract': '1', 'X-Keep': 'y', 'X-CodeMie-Project': 'p' };
    stripAnalyticsOnlyHeaders(headers);
    expect(headers).toEqual({ 'X-Keep': 'y', 'X-CodeMie-Project': 'p' });
  });
});

describe('sendGuard', () => {
  it('a stopped session sends nothing', async () => {
    const r = rec();
    await writeStop(recordKey(api, owner, 's1'), 'folder_changed', 's1');
    expect(await sendGuard(recordKey(api, owner, 's1'), r)).toBe(false);
  });

  it('revoked consent stops the bound session (never downgrades it by dropping the header)', async () => {
    const scope = { owner_hash: owner, api_identity: api, project: 'proj' };
    await connectFolder(scope, join(home, 'repo'));
    const ref = (await resolveConsent(scope, join(home, 'repo')))!;
    const r = rec({ consent_ref: ref });
    const key = recordKey(api, owner, 's1');
    expect(await sendGuard(key, r)).toBe(true);
    await disconnectFolder(scope, join(home, 'repo'));
    expect(await sendGuard(key, r)).toBe(false);
    expect(await isStopped(key)).toBe(true);
  });

  it('a collection generation mismatch stops the session; unreadable preferences send nothing', async () => {
    const key = recordKey(api, owner, 's1');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(join(home, '.codemie', 'claude-analytics.json'), JSON.stringify({ collectionGeneration: 2 }));
    expect(await sendGuard(key, rec({ collection_generation: 1 }))).toBe(false);
    expect(await isStopped(key)).toBe(true);
    const key2 = recordKey(api, owner, 's2');
    writeFileSync(join(home, '.codemie', 'claude-analytics.json'), 'garbage');
    expect(await sendGuard(key2, rec({ session_id: 's2' }))).toBe(false);
    expect(await isStopped(key2)).toBe(false);
  });

  it('legacy-recorded sessions pass unchanged', async () => {
    expect(await sendGuard(recordKey(api, owner, 's1'), rec({ funding_route: undefined }))).toBe(true);
  });
});

describe('sendGuard: a proxy-profile session that froze a folder consent', () => {
  const id = { owner_hash: ownerHash('user@example.com'), api_identity: apiIdentity(api) };
  const own = { ...id, project: 'proj' };
  const key = recordKey(id.api_identity, id.owner_hash, 's1');
  /** The session's record, its reference frozen from the folder entry of `entryProject` as an older CLI recorded it. */
  const frozen = async (entryProject = own.project): Promise<EvidenceRecord> => {
    const entry = { ...id, project: entryProject };
    await connectFolder(entry, join(home, 'repo'));
    return rec({ ...id, po: 'p', consent_ref: (await resolveConsent(entry, join(home, 'repo')))! });
  };

  it('sends under the folder consent of its own project while the project has no answer', async () => {
    const r = await frozen();
    expect(await sendGuard(key, r)).toBe(true);
    expect(await isStopped(key)).toBe(false);
  });

  it('an unreadable store refuses the send without a stop, and the session sends again once it is readable', async () => {
    const r = await frozen();
    await writeAnswer(own, 'yes');
    const stored = readFileSync(consentStorePath(), 'utf-8');
    writeFileSync(consentStorePath(), 'garbage');
    expect(await sendGuard(key, r)).toBe(false);
    expect(await isStopped(key)).toBe(false);
    writeFileSync(consentStorePath(), stored);
    expect(await sendGuard(key, r)).toBe(true);
  });

  it("under another project's folder consent it waits for the answer: a yes sends, a no stops", async () => {
    const r = await frozen('other-q');
    expect(await sendGuard(key, r)).toBe(false);
    expect(await isStopped(key)).toBe(false);
    await writeAnswer(own, 'yes');
    expect(await sendGuard(key, r)).toBe(true);
    await writeAnswer(own, 'no');
    expect(await sendGuard(key, r)).toBe(false);
    expect(await isStopped(key)).toBe(true);
  });

  it('a session stopped earlier stays refused when its reference holds, and its marker is not touched', async () => {
    const r = await frozen();
    await writeStop(key, 'consent_revoked', 's1');
    const marker = join(evidenceDir(), stopFileName(key));
    const before = readFileSync(marker, 'utf-8');
    expect(await sendGuard(key, r)).toBe(false);
    await writeAnswer(own, 'yes');
    expect(await sendGuard(key, r)).toBe(false);
    expect(readFileSync(marker, 'utf-8')).toBe(before);
  });
});
