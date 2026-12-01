/**
 * scopeViolation(): a proxy-origin record is not compared with the cwd project; its consent coverage still applies.
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvidenceRecord } from '../record-store.js';

const mocks = vi.hoisted(() => ({ consentHolds: vi.fn() }));
vi.mock('../consent-store.js', () => ({ consentHolds: mocks.consentHolds }));
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js', () => ({ readClaudeAnalyticsPreferences: vi.fn() }));

const { scopeViolation } = await import('../session-scope.js');

const record = (over: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  schema: 1, created: 0, last_used: 0,
  session_id: 's1', launch_mode: 'native', routed_via_codemie: true, routing_proof: 'proven',
  project: 'P', project_source: 'profile', api_identity: 'https://api', owner_hash: 'a'.repeat(64),
  funding_route: 'subscription', collection_generation: 0, ...over,
});

describe('scopeViolation — proxy-origin records', () => {
  beforeEach(() => {
    mocks.consentHolds.mockReset();
  });

  it('a proxy record whose folder resolves to another project is not folder_changed', async () => {
    expect(await scopeViolation(record({ po: 'p' }), { cwd: '/other', projectAtCwd: 'epm-cdme', generation: 0 })).toBeUndefined();
  });

  it("a proxy record's consent still has to cover the folder", async () => {
    mocks.consentHolds.mockImplementation(async (_ref: string, _scope: unknown, cwd?: string) => cwd === undefined);
    const r = record({ po: 'p', consent_ref: 'abcdef0123456789' });
    expect(await scopeViolation(r, { cwd: '/uncovered', projectAtCwd: 'epm-cdme', generation: 0 })).toBe('folder_changed');
  });

  it('the consent scope carries the proxy origin, so a folder consent granted for another project can hold', async () => {
    mocks.consentHolds.mockResolvedValue(true);
    await scopeViolation(record({ po: 'p', consent_ref: 'abcdef0123456789' }), { cwd: '/repo', projectAtCwd: 'epm-cdme', generation: 0 });
    expect(mocks.consentHolds).toHaveBeenCalledWith('abcdef0123456789', expect.objectContaining({ project: 'P', proxyProject: true }), '/repo');
    mocks.consentHolds.mockClear();
    await scopeViolation(record({ consent_ref: 'abcdef0123456789' }), { cwd: '/repo', projectAtCwd: 'P', generation: 0 });
    expect(mocks.consentHolds).toHaveBeenCalledWith('abcdef0123456789', expect.objectContaining({ proxyProject: false }), '/repo');
  });

  it('a cwd record is still compared with the folder project', async () => {
    expect(await scopeViolation(record(), { cwd: '/other', projectAtCwd: 'epm-cdme', generation: 0 })).toBe('folder_changed');
  });

  it('the generation check still applies to a proxy record', async () => {
    expect(await scopeViolation(record({ po: 'p' }), { projectAtCwd: 'P', generation: 1 })).toBe('generation_changed');
  });
});
