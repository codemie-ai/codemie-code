/**
 * Tests for the single analytics gate combining preferences and the allowlist.
 * @group unit
 */
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readClaudeAnalyticsPreferences = vi.fn();
const isProjectExcluded = vi.fn();
vi.mock('../claude-code-otlp.preferences.js', () => ({
  readClaudeAnalyticsPreferences,
  isProjectExcluded,
}));

const readAllowlistState = vi.fn();
const isProjectTracked = vi.fn();
vi.mock('../claude-code-otlp.allowlist.js', () => ({
  readAllowlistState,
  isProjectTracked,
}));

describe('evaluateClaudeAnalyticsGate', () => {
  beforeEach(() => {
    vi.resetModules();
    readClaudeAnalyticsPreferences.mockReset();
    isProjectExcluded.mockReset();
    readAllowlistState.mockReset();
    isProjectTracked.mockReset();

    readClaudeAnalyticsPreferences.mockResolvedValue({
      kind: 'ok',
      value: { version: 1, enabled: true, excludedProjects: [] },
    });
    isProjectExcluded.mockResolvedValue(false);
    readAllowlistState.mockResolvedValue({ kind: 'absent' });
    isProjectTracked.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns preferences-corrupt when the preferences file is corrupt', async () => {
    readClaudeAnalyticsPreferences.mockResolvedValue({ kind: 'corrupt' });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({
      tracked: false,
      reason: 'preferences-corrupt',
    });
  });

  it('returns disabled when enabled is false', async () => {
    readClaudeAnalyticsPreferences.mockResolvedValue({
      kind: 'ok',
      value: { version: 1, enabled: false, excludedProjects: [] },
    });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'disabled' });
  });

  it('returns project-excluded when the project is excluded', async () => {
    isProjectExcluded.mockResolvedValue(true);
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'project-excluded' });
  });

  it('returns not-in-allowlist for a folder outside a readable list', async () => {
    const { isProjectTracked: realIsProjectTracked } =
      await vi.importActual<typeof import('@/agents/core/project-allowlist.js')>('@/agents/core/project-allowlist.js');
    isProjectTracked.mockImplementation(realIsProjectTracked);
    readAllowlistState.mockResolvedValue({ kind: 'valid', paths: [resolve('allowed-project')] });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate(resolve('elsewhere'))).toEqual({ tracked: false, reason: 'not-in-allowlist' });
  });

  it('returns allowlist-unresolved when the list cannot be read', async () => {
    readAllowlistState.mockResolvedValue({ kind: 'invalid' });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'allowlist-unresolved' });
  });

  it.each([
    ['undefined', undefined],
    ['empty', ''],
  ])('returns allowlist-unresolved for a non-empty list and a %s cwd', async (_label, cwd) => {
    readAllowlistState.mockResolvedValue({ kind: 'valid', paths: [resolve('allowed-project')] });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate(cwd)).toEqual({ tracked: false, reason: 'allowlist-unresolved' });
  });

  it('an earlier answer wins over an unreadable list: disabled', async () => {
    readClaudeAnalyticsPreferences.mockResolvedValue({
      kind: 'ok',
      value: { version: 1, enabled: false, excludedProjects: [] },
    });
    readAllowlistState.mockResolvedValue({ kind: 'invalid' });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'disabled' });
  });

  it('an empty readable list with no cwd is tracked', async () => {
    const { isProjectTracked: realIsProjectTracked } =
      await vi.importActual<typeof import('@/agents/core/project-allowlist.js')>('@/agents/core/project-allowlist.js');
    isProjectTracked.mockImplementation(realIsProjectTracked);
    readAllowlistState.mockResolvedValue({ kind: 'valid', paths: [] });
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate(undefined)).toEqual({ tracked: true, reason: 'tracked' });
  });

  it('returns tracked when nothing blocks it', async () => {
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: true, reason: 'tracked' });
  });

  it('exclusion wins over an allowlist entry covering the same path', async () => {
    isProjectExcluded.mockResolvedValue(true);
    isProjectTracked.mockResolvedValue(true);
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'project-excluded' });
  });

  it('exclusion applies when the allowlist is absent (Global scope)', async () => {
    readAllowlistState.mockResolvedValue({ kind: 'absent' });
    isProjectTracked.mockResolvedValue(true);
    isProjectExcluded.mockResolvedValue(true);
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate('/proj')).toEqual({ tracked: false, reason: 'project-excluded' });
  });

  it('is a strict superset of isProjectTracked when preferences are absent/default', async () => {
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    isProjectTracked.mockResolvedValue(true);
    expect((await evaluateClaudeAnalyticsGate('/proj')).tracked).toBe(true);
    isProjectTracked.mockResolvedValue(false);
    expect((await evaluateClaudeAnalyticsGate('/proj')).tracked).toBe(false);
  });

  it('cwd undefined: the gate defers to isProjectExcluded, which fails closed when something is excluded', async () => {
    isProjectExcluded.mockResolvedValue(true);
    isProjectTracked.mockResolvedValue(true);
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate(undefined)).toEqual({ tracked: false, reason: 'project-excluded' });
  });

  it('excluded folder, project scope and disabled analytics still track a session-proxy session', async () => {
    const { SessionProxyPolicy, BackendPolicy } = await import('@/agents/core/collection-policy.js');
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    const cases: Array<() => void> = [
      () => isProjectExcluded.mockResolvedValue(true),
      () => isProjectTracked.mockResolvedValue(false),
      () => readClaudeAnalyticsPreferences.mockResolvedValue({ kind: 'ok', value: { version: 1, enabled: false, excludedProjects: [] } }),
    ];
    for (const filter of cases) {
      filter();
      expect(await evaluateClaudeAnalyticsGate('/proj', new SessionProxyPolicy())).toEqual({ tracked: true, reason: 'tracked' });
      expect((await evaluateClaudeAnalyticsGate('/proj', new BackendPolicy())).tracked).toBe(false);
    }
  });

  it('cwd undefined with nothing excluded falls through to the allowlist check (unchanged)', async () => {
    isProjectExcluded.mockResolvedValue(false);
    isProjectTracked.mockResolvedValue(true);
    const { evaluateClaudeAnalyticsGate } = await import('../claude-code-otlp.gate.js');
    expect(await evaluateClaudeAnalyticsGate(undefined)).toEqual({ tracked: true, reason: 'tracked' });
  });
});
