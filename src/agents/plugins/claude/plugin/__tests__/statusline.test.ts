import { describe, it, expect, vi } from 'vitest';
import { resolve, dirname, basename, join } from 'path';
import { pathToFileURL } from 'url';
import {
  selectBudgetRow,
  formatBudgetSegment,
  sharedProjectSpend,
  extractBasicInfo,
  formatDuration,
  buildStatusLine,
  isManagedSession,
  truncate,
  resolveBudget,
  isMainModule,
  ctxBar,
  lookupRate,
  computeSessionCost,
  rateCardFromLiteLlm,
  isRoutingConfigured,
  lookupNominalLabel,
  normalizeModelId,
} from '../statusline.js';
import { priceTable, resolvePrice, canonicalizeModelId } from '@/utils/pricing.js';
import { loadLiteLlmPrices } from '@/utils/litellm-prices.js';
import { packLiteLlmRows, unpackLiteLlmRows } from '@/utils/litellm-rows.js';

const YELLOW = '\x1b[0;33m';
const GREEN = '\x1b[0;32m';
const RED = '\x1b[0;31m';

describe('selectBudgetRow', () => {
  const projectRow = { project_name: 'my-project (cli)', current_spending: 5, total: 4,
    budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 120, is_default: false, is_shared_limit: false };
  const personalRow = { project_name: 'user@epam.com (cli)', current_spending: 1.78, total: 1.19,
    budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true, is_shared_limit: false };
  const sharedRow = { project_name: 'shared-proj (cli)', current_spending: 13, total: 11,
    budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 200, is_default: false, is_shared_limit: true };
  const rows = [projectRow, personalRow, sharedRow];

  it('AC1: selects the project row when project matches', () => {
    expect(selectBudgetRow(rows, 'my-project', 'user@epam.com')).toBe(projectRow);
  });

  it('AC1: matches case-insensitively', () => {
    expect(selectBudgetRow(rows, 'MY-PROJECT', 'user@epam.com')).toBe(projectRow);
  });

  it('AC2: does not return the personal row when a project row exists', () => {
    expect(selectBudgetRow(rows, 'my-project', 'user@epam.com')).not.toBe(personalRow);
  });

  it('AC4: no project → is_default row returned', () => {
    expect(selectBudgetRow(rows, null, 'user@epam.com')).toBe(personalRow);
    expect(selectBudgetRow(rows, undefined, 'user@epam.com')).toBe(personalRow);
  });

  it('AC4a: project with no CLI row → is_default fallback', () => {
    expect(selectBudgetRow(rows, 'unknown-project', 'user@epam.com')).toBe(personalRow);
  });

  it('AC7: no matching rows at all → undefined', () => {
    expect(selectBudgetRow([], 'my-project', 'user@epam.com')).toBeUndefined();
  });

  it('is_default absent safety net: match by email pattern when no is_default field', () => {
    const noDefaultRows = [{ ...personalRow, is_default: undefined }];
    expect(selectBudgetRow(noDefaultRows, null, 'user@epam.com')).toBeDefined();
  });

  it('AC5: shared-limit row selected when project matches', () => {
    expect(selectBudgetRow(rows, 'shared-proj', 'user@epam.com')).toBe(sharedRow);
  });

  it('AC5a: member with a fixed override sees the project row carrying their own limit', () => {
    const overrideProjectRow = { project_name: 'shared-proj (cli)', current_spending: 2, total: 5,
      budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 40, is_default: false, is_shared_limit: false };
    expect(selectBudgetRow([overrideProjectRow, personalRow], 'shared-proj', 'user@epam.com')).toBe(overrideProjectRow);
  });

  it('AC5: shared-pot member keeps the pot even when a non-default personal CLI row exists', () => {
    const nonDefaultPersonal = { ...personalRow, is_default: false };
    expect(selectBudgetRow([sharedRow, nonDefaultPersonal], 'shared-proj', 'user@epam.com')).toBe(sharedRow);
  });
});

describe('formatBudgetSegment', () => {
  it('formats current spend, percentage, and reset date — never budget_limit', () => {
    const row = { current_spending: 12.34, budget_limit: 999, total: 41, budget_reset_at: '2026-07-15T00:00:00.000Z' };
    const result = formatBudgetSegment(row);
    expect(result.text).toContain('$12.34');
    expect(result.text).toContain('41%');
    expect(result.text).not.toContain('999');
    expect(result.pct).toBe(41);
  });

  it('returns null for a null row', () => {
    expect(formatBudgetSegment(null)).toBeNull();
  });

  it('returns null when spend is unavailable (current_spending null) instead of throwing', () => {
    const row = { current_spending: null, budget_limit: 40, total: null, budget_reset_at: null, spend_unavailable: true };
    expect(formatBudgetSegment(row)).toBeNull();
  });

  it.each([undefined, '', 'abc', NaN])('returns null for unusable spend %p', (spend) => {
    expect(formatBudgetSegment({ current_spending: spend, total: 10, budget_reset_at: '2026-12-01T00:00:00Z' })).toBeNull();
  });

  it('accepts numeric strings for spend and percentage', () => {
    const result = formatBudgetSegment({ current_spending: '12.5', total: '41.4', budget_reset_at: '2026-07-15T00:00:00.000Z' });
    expect(result.text).toContain('$12.50');
    expect(result.text).toContain('41%');
    expect(result.pct).toBe(41);
  });

  it('treats an unusable percentage as 0% while still showing the spend', () => {
    expect(formatBudgetSegment({ current_spending: 3, total: null, budget_reset_at: null }).text).toBe('$3.00 (0%) resets ?');
  });
});

describe('formatBudgetSegment: shared pot vs member override', () => {
  const reset = '2026-12-20T00:00:00Z';
  const resetLabel = new Date(reset).toLocaleDateString();
  const sharedPot = { project_name: 'qa-p2-pot (cli)', current_spending: 11.11, budget_limit: 500, total: 50,
    budget_reset_at: reset, is_default: false, is_shared_limit: true };

  it('shared pot: shows the whole-project spend derived from total and budget_limit, not the member own spend', () => {
    const result = formatBudgetSegment(sharedPot);
    expect(result.text).toBe(`$250.00 (50%) resets ${resetLabel}`);
    expect(result.text).not.toContain('11.11');
    expect(result.pct).toBe(50);
  });

  it('shared pot: derived spend stays consistent with the percentage for fractional totals', () => {
    const result = formatBudgetSegment({ ...sharedPot, budget_limit: 200, total: 12.5 });
    expect(result.text).toContain('$25.00');
    expect(result.text).toContain('(13%)');
  });

  it('shared pot: accepts numeric strings for budget_limit and total', () => {
    const result = formatBudgetSegment({ ...sharedPot, budget_limit: '500', total: '50' });
    expect(result.text).toContain('$250.00');
  });

  it('shared pot: falls back to the row spend when the limit is unusable, never dividing by zero', () => {
    for (const budget_limit of [0, -5, null, undefined, 'abc']) {
      const result = formatBudgetSegment({ ...sharedPot, budget_limit });
      expect(result.text).toContain('$11.11');
    }
  });

  it('member override: shows the member own spend against the own limit, not a project figure', () => {
    const override = { ...sharedPot, current_spending: 11.11, budget_limit: 40, total: 28, is_shared_limit: false };
    const result = formatBudgetSegment(override);
    expect(result.text).toBe(`$11.11 (28%) resets ${resetLabel}`);
    expect(result.text).not.toContain('11.20'); // 40 * 28% would be the wrong, derived figure
  });

  it('non-shared row without is_shared_limit keeps its own spend', () => {
    expect(formatBudgetSegment({ current_spending: 7, budget_limit: 100, total: 50, budget_reset_at: reset }).text).toContain('$7.00');
  });

  describe('sharedProjectSpend', () => {
    it('returns limit * total / 100 only for shared rows', () => {
      expect(sharedProjectSpend(sharedPot)).toBe(250);
      expect(sharedProjectSpend({ ...sharedPot, is_shared_limit: false })).toBeNull();
      expect(sharedProjectSpend({ ...sharedPot, is_shared_limit: undefined })).toBeNull();
      expect(sharedProjectSpend(null)).toBeNull();
    });

    it('returns null when total is not a finite number', () => {
      expect(sharedProjectSpend({ ...sharedPot, total: null })).toBeNull();
      expect(sharedProjectSpend({ ...sharedPot, total: 'x' })).toBeNull();
    });
  });
});

describe('extractBasicInfo', () => {
  it('extracts model, project, context, cost, and duration from a full Claude Code payload', () => {
    const ctx = {
      workspace: { current_dir: '/Users/me/repos/my-project' },
      model: { display_name: 'Claude Sonnet 5' },
      context_window: { used_percentage: 42, total_input_tokens: 12345, total_output_tokens: 678 },
      cost: { total_cost_usd: 1.2345, total_duration_ms: 125000 },
    };
    const info = extractBasicInfo(ctx);
    expect(info.projectName).toBe('my-project');
    expect(info.model).toBe('Claude Sonnet 5');
    expect(info.ctxPct).toBe(42);
    expect(info.tokIn).toBe(12345);
    expect(info.tokOut).toBe(678);
    expect(info.cost).toBe(1.2345);
    expect(info.durationMs).toBe(125000);
  });

  it('returns safe defaults for an empty/malformed payload', () => {
    const info = extractBasicInfo({});
    expect(info.projectName).toBe('');
    expect(info.model).toBe('');
    expect(info.ctxPct).toBeNull();
    expect(info.cost).toBeNull();
    expect(info.durationMs).toBeNull();
  });
});

describe('isRoutingConfigured', () => {
  const env = { CODEMIE_ROUTER_MODEL_IDS: JSON.stringify(['sy-smart-router']) };

  it('matches a bare router id', () => {
    expect(isRoutingConfigured(env, 'sy-smart-router')).toBe(true);
  });

  it('matches a router id carrying the [1m] context suffix', () => {
    expect(isRoutingConfigured(env, 'sy-smart-router[1m]')).toBe(true);
    expect(isRoutingConfigured(env, 'sy-smart-router[1M]')).toBe(true);
  });

  it('does not match a non-router id with or without the suffix', () => {
    expect(isRoutingConfigured(env, 'claude-sonnet-4-6')).toBe(false);
    expect(isRoutingConfigured(env, 'claude-sonnet-4-6[1m]')).toBe(false);
  });
});

describe('lookupNominalLabel', () => {
  const labels = { 'sy-smart-router': 'Smart Router', 'claude-sonnet-5[1m]': 'Sonnet 5 (1M)' };

  it('returns the label for an exact id', () => {
    expect(lookupNominalLabel(labels, 'sy-smart-router')).toBe('Smart Router');
    expect(lookupNominalLabel(labels, 'claude-sonnet-5[1m]')).toBe('Sonnet 5 (1M)');
  });

  it('falls back to the bare id when the reported id carries the [1m] suffix', () => {
    expect(lookupNominalLabel(labels, 'sy-smart-router[1m]')).toBe('Smart Router');
  });

  it('returns undefined when neither form is labelled', () => {
    expect(lookupNominalLabel(labels, 'claude-opus-5[1m]')).toBeUndefined();
    expect(lookupNominalLabel(labels, '')).toBeUndefined();
  });
});

describe('normalizeModelId', () => {
  it('strips a region-prefixed Bedrock id', () => {
    expect(normalizeModelId('eu.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('strips a bare Bedrock on-demand id with no region prefix (EPMCDME-15316)', () => {
    // Through ai-run-sso, the background/small model comes back with no region segment at
    // all — without this, the live statusline's displayed name for a Haiku-only session kept
    // the full `anthropic.claude-haiku-...-v1:0` id instead of the human-readable form.
    expect(normalizeModelId('anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('returns empty string for a falsy input', () => {
    expect(normalizeModelId('')).toBe('');
  });
});

describe('formatDuration', () => {
  it('formats milliseconds as "Xm Ys"', () => {
    expect(formatDuration(125000)).toBe('2m 5s');
  });

  it('returns null for null/undefined input', () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(undefined)).toBeNull();
  });

  it('returns null instead of "NaNm NaNs" for non-numeric or negative input', () => {
    expect(formatDuration(NaN)).toBeNull();
    expect(formatDuration(-1)).toBeNull();
    expect(formatDuration('not-a-number')).toBeNull();
  });
});

describe('ctxBar', () => {
  it('renders a 10-segment filled/empty bar plus the percentage', () => {
    const bar = ctxBar(50);
    expect(bar).toContain('50%');
    expect(bar).toContain('█████░░░░░');
  });

  it('colors the bar green below 70%, yellow from 70-89%, red at 90%+', () => {
    expect(ctxBar(50)).toContain(GREEN);
    expect(ctxBar(75)).toContain(YELLOW);
    expect(ctxBar(95)).toContain(RED);
  });

  it('returns null for non-numeric or missing input', () => {
    expect(ctxBar(null)).toBeNull();
    expect(ctxBar(undefined)).toBeNull();
    expect(ctxBar(NaN)).toBeNull();
    expect(ctxBar('not-a-number')).toBeNull();
  });
});

describe('truncate', () => {
  it('returns text within the limit untouched', () => {
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('a'.repeat(10), 10)).toBe('a'.repeat(10));
  });

  it('cuts longer text to max-1 characters plus an ellipsis', () => {
    const out = truncate('a'.repeat(30), 10);
    expect(out).toBe(`${'a'.repeat(9)}…`);
    expect(Array.from(out)).toHaveLength(10);
  });

  it('returns an empty string for non-string or empty input', () => {
    expect(truncate(undefined, 10)).toBe('');
    expect(truncate(null, 10)).toBe('');
    expect(truncate(42, 10)).toBe('');
    expect(truncate('', 10)).toBe('');
  });
});

describe('isManagedSession', () => {
  it('is true when CODEMIE_SESSION_ID is set', () => {
    expect(isManagedSession({ CODEMIE_SESSION_ID: 'abc' })).toBe(true);
  });

  it('is false when CODEMIE_SESSION_ID is absent', () => {
    expect(isManagedSession({})).toBe(false);
  });

  it('is false when CODEMIE_SESSION_ID is an empty string', () => {
    expect(isManagedSession({ CODEMIE_SESSION_ID: '' })).toBe(false);
  });

  it('is false when CODEMIE_SESSION_ID is whitespace only', () => {
    expect(isManagedSession({ CODEMIE_SESSION_ID: '   ' })).toBe(false);
  });
});

describe('buildStatusLine', () => {
  const basic = {
    projectName: 'my-project', branch: 'main', model: 'Claude Sonnet 5',
    ctxPct: 42, cost: 1.5, costExact: true, durationMs: 65000,
  };
  const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
  const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

  it('truncates a long branch to 20 characters inside the parens and keeps the cost visible', () => {
    const branch = 'feature/EPMCDME-15429-' + 'x'.repeat(23);
    expect(branch.length).toBe(45);
    const plain = stripAnsi(buildStatusLine({ ...basic, branch }));
    const inner = plain.match(/\(([^)]*)\)/)![1];
    expect(Array.from(inner)).toHaveLength(20);
    expect(inner.endsWith('…')).toBe(true);
    expect(plain).not.toContain(branch);
    expect(plain).toContain('$1.5000');
  });

  it('truncates a long project name to 20 characters inside the brackets and keeps the cost visible', () => {
    const plain = stripAnsi(buildStatusLine({ ...basic, projectName: 'p'.repeat(27) }));
    const inner = plain.match(/^\[([^\]]*)\]/)![1];
    expect(Array.from(inner)).toHaveLength(20);
    expect(inner.endsWith('…')).toBe(true);
    expect(plain).toContain('$1.5000');
  });

  it('prefixes [⏺ CodeMie] as the first segment for managed sessions', () => {
    const line = buildStatusLine({ ...basic, managed: true });

    // Verify visible output and segment ordering: the CodeMie badge leads, before the project.
    expect(stripAnsi(line)).toMatch(/^\[⏺ CodeMie\] \| \[my-project\]/);

    // Verify ANSI styling of the managed-session prefix: bold lavender brackets/label around a
    // bold bright-green dot, each span closed with a reset so colors never bleed into later segments.
    expect(line.startsWith(
      '\x1b[1;38;2;177;185;249m[\x1b[0m\x1b[1;92m⏺\x1b[0m\x1b[1;38;2;177;185;249m CodeMie]\x1b[0m',
    )).toBe(true);
  });

  it('omits the segment for plain sessions', () => {
    // Both an absent flag and an explicit false must leave plain `claude` sessions untouched.
    for (const args of [{ ...basic }, { ...basic, managed: false }]) {
      const line = buildStatusLine(args);

      // Verify no CodeMie branding leaks into the raw output (text or dot glyph).
      expect(line).not.toContain('CodeMie');
      expect(line).not.toContain('⏺');

      // Verify the project segment stays first, as it was before the badge existed.
      expect(stripAnsi(line)).toMatch(/^\[my-project\]/);
    }
  });

  it('renders only the segment when nothing else is available', () => {
    // Verify the badge stands alone, with no dangling " | " separator, when no other data exists.
    expect(stripAnsi(buildStatusLine({ managed: true }))).toBe('[⏺ CodeMie]');
  });

  it('truncates a long project name in a managed session without confusing it with the segment', () => {
    const plain = stripAnsi(buildStatusLine({ ...basic, managed: true, projectName: 'p'.repeat(27) }));
    // Capture the project segment that follows the badge. The badge's own brackets must not be
    // mistaken for the project's, which is why the pattern is anchored on the badge text.
    const inner = plain.match(/^\[⏺ CodeMie\] \| \[([^\]]*)\]/)![1];

    // Verify the 27-char name is capped at 20 code points and ends with an ellipsis.
    expect(Array.from(inner)).toHaveLength(20);
    expect(inner.endsWith('…')).toBe(true);

    // Verify truncating the project does not drop later segments.
    expect(plain).toContain('$1.5000');
  });

  it('always renders basic info (including session cost and duration)', () => {
    const line = buildStatusLine({ ...basic });
    expect(line).not.toContain('⚠');
    expect(line).toContain('$1.5000');
    expect(line).toContain('1m 5s');
    expect(line).toContain('[my-project]');
    expect(line).toContain('(main)');
    expect(line).toContain('[Claude Sonnet 5]');
  });

  it('renders the context-% as a colored bar, and the cost in its own distinct (yellow) color', () => {
    const line = buildStatusLine({ ...basic });
    expect(line).toContain('42%');
    expect(line).toContain('████░░░░░░'); // 42% -> 4 filled segments
    expect(line).toContain(`${YELLOW}$1.5000${'\x1b[0m'}`);
  });

  it('marks the cost an estimate only when it was not priced from the transcript', () => {
    expect(buildStatusLine({ ...basic, costExact: true })).toContain(`${YELLOW}$1.5000`);
    expect(buildStatusLine({ ...basic, costExact: false })).toContain(`${YELLOW}~$1.5000`);
  });

  it('renders the budget segment right after the project name, colored by usage', () => {
    const line = buildStatusLine({ ...basic, budget: { text: '$12.34 (41%) resets 7/15/2026', pct: 41 } });
    expect(line).toContain(`${YELLOW}$12.34 (41%) resets 7/15/2026`);
    expect(line.indexOf('[my-project]')).toBeLessThan(line.indexOf('$12.34'));
    expect(line.indexOf('$12.34')).toBeLessThan(line.indexOf('(main)'));
    expect(line.indexOf('(main)')).toBeLessThan(line.indexOf('$1.5000'));
    expect(line.indexOf('[Claude Sonnet 5]')).toBeLessThan(line.indexOf('$1.5000'));
    expect(line.indexOf('$1.5000')).toBeLessThan(line.indexOf('████░░░░░░'));
  });

  it('keeps the session cost within the first 110 columns in the worst case', () => {
    const line = buildStatusLine({
      ...basic,
      projectName: 'p'.repeat(60),
      branch: 'b'.repeat(80),
      budget: { text: '$12.34 (41%) resets 7/15/2026', pct: 41 },
      tokIn: 1234,
      tokOut: 56,
    });
    const plain = stripAnsi(line);
    expect(plain.indexOf('$1.5000') + '$1.5000'.length).toBeLessThanOrEqual(110);
    const costAt = line.indexOf('$1.5000');
    expect(costAt).toBeLessThan(line.indexOf('████░░░░░░'));
    expect(costAt).toBeLessThan(line.indexOf('in:'));
    expect(costAt).toBeLessThan(line.indexOf('1m 5s'));
  });

  it('shows the budget error only when there is no budget', () => {
    expect(buildStatusLine({ ...basic, budgetError: 'reauthenticate' })).toContain('⚠ reauthenticate');
    const both = buildStatusLine({ ...basic, budget: { text: '$1.00 (5%) resets 7/15/2026', pct: 5 }, budgetError: 'reauthenticate' });
    expect(both).not.toContain('⚠');
  });

  it('does not throw and omits the cost segment when cost is non-numeric', () => {
    expect(() => buildStatusLine({ ...basic, cost: 'not-a-number' })).not.toThrow();
    const line = buildStatusLine({ ...basic, cost: 'not-a-number' });
    expect(line).not.toContain('NaN');
    expect(line).toContain('[my-project]'); // basic info still renders
  });
});

describe('resolveBudget', () => {
  // Path-aware rather than call-ordered: resolveBudget reads both the CodeMie config and the
  // budget cache, and ordering the mocks by call index silently mis-feeds them the moment that
  // read order changes. Dispatch on the filename instead.
  const readFileFor = (config: unknown, cache?: unknown) =>
    vi.fn(async (filePath: string) => {
      if (String(filePath).endsWith('codemie-cli.config.json')) return JSON.stringify(config);
      if (cache !== undefined) return JSON.stringify(cache);
      throw new Error('no cache');
    });

  it('skips silently (no error) when there is no CodeMie config at all', async () => {
    const readFile = vi.fn().mockRejectedValue(new Error('ENOENT'));
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: null, budgetError: null });
  });

  it('skips silently when the profile is missing codeMieUrl/baseUrl/userEmail', async () => {
    const readFile = readFileFor({ activeProfile: 'default', profiles: { default: {} } });
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: null, budgetError: null });
  });

  it('skips silently when codeMieUrl/userEmail only exist on the profile — migration 006 moved them to workspace/top-level', async () => {
    const readFile = readFileFor({
      activeProfile: 'default',
      // Pre-fix (stale) shape: codeMieUrl/userEmail stranded on the profile with no
      // top-level `workspace`/`userEmail`. Must not be read from the profile object —
      // regression test for the statusline reading raw profile fields post-migration.
      profiles: { default: { codeMieUrl: 'https://x', baseUrl: 'https://x/api', userEmail: 'me@x.com' } },
    });
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: null, budgetError: null });
  });

  it('returns a "reauthenticate" error when no auth headers are available', async () => {
    const readFile = readFileFor({
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api' } },
      });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue(null);
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl });
    expect(result).toEqual({ budget: null, budgetError: 'reauthenticate' });
  });

  it('returns the HTTP error message when the fetch fails', async () => {
    const readFile = readFileFor({
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api' } },
      });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });
    expect(result).toEqual({ budget: null, budgetError: 'HTTP 500' });
  });

  it('resolves and caches the matched budget row on success', async () => {
    const readFile = readFileFor({
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api' } },
      });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [{ project_name: 'me@x.com (cli)', current_spending: 5, total: 10, budget_reset_at: '2026-07-15T00:00:00.000Z' }] } }),
    });
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const result = await resolveBudget({ readFile, writeFile, fetchImpl, getAuthHeadersImpl });
    expect(result.budgetError).toBeNull();
    expect(result.budget.text).toContain('$5.00');
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('budget-cache.json'), expect.any(String), 'utf8');
  });

  const CONFIG = {
    activeProfile: 'default',
    userEmail: 'me@x.com',
    workspace: { codeMieUrl: 'https://x' },
    profiles: { default: { baseUrl: 'https://x/api' } },
  };

  it('returns the fresh cached value without touching the network when cache is fresh', async () => {
    const readFile = readFileFor(CONFIG, { schema: 4, profile: 'default', project: '', ts: Date.now(), value: { text: 'cached', pct: 5 } });
    const fetchImpl = vi.fn();
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: { text: 'cached', pct: 5 }, budgetError: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('ignores a cache entry written for a different profile', async () => {
    // Budgets are per-profile and every session shares one cache file, so an entry from another
    // profile must not be shown here — it would report someone else's budget for up to the TTL.
    const readFile = readFileFor(CONFIG, { schema: 4, profile: 'other-profile', project: '', ts: Date.now(), value: { text: 'cached', pct: 5 } });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue(null);
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl });
    expect(result).toEqual({ budget: null, budgetError: 'reauthenticate' }); // fell through to a live lookup
  });

  it('treats a pre-upgrade string-shaped cache entry as a cache miss instead of using it', async () => {
    // Old cache format: value was a plain string, not { text, pct }.
    const readFile = readFileFor(CONFIG, { ts: Date.now(), value: '$5.00/$10 (50%)', pct: 50 });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue(null);
    const fetchImpl = vi.fn();
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });
    expect(result).toEqual({ budget: null, budgetError: 'reauthenticate' }); // cache rejected, live lookup attempted
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('cache migration: discards a schema-3 entry and replaces it with a schema-4 entry holding the project spend', async () => {
    const staleSchema3 = { schema: 3, profile: 'default', project: 'qa-p2-pot', ts: Date.now(), value: { text: '$11.11 (50%) resets 12/20/2026', pct: 50 }, error: null };
    const readFile = readFileFor({ ...CONFIG, profiles: { default: { baseUrl: 'https://x/api', codeMieProject: 'qa-p2-pot' } } }, staleSchema3);
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [{ project_name: 'qa-p2-pot (cli)', current_spending: 11.11, budget_limit: 500, total: 50,
        budget_reset_at: '2026-12-20T00:00:00Z', is_default: false, is_shared_limit: true }] } }),
    });
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const result = await resolveBudget({ readFile, writeFile, fetchImpl, getAuthHeadersImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1); // stale entry not served
    expect(result.budget.text).toContain('$250.00');
    expect(result.budget.text).not.toContain('11.11');
    const written = JSON.parse(writeFile.mock.calls[0][1]);
    expect(written.schema).toBe(4);
    expect(written.project).toBe('qa-p2-pot');
    expect(written.value.text).toContain('$250.00');
  });

  it('cache migration: a fresh schema-4 entry is still served without a lookup', async () => {
    const readFile = readFileFor(CONFIG, { schema: 4, profile: 'default', project: '', ts: Date.now(), value: { text: '$250.00 (50%) resets 12/20/2026', pct: 50 }, error: null });
    const fetchImpl = vi.fn();
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl: vi.fn() });
    expect(result.budget.text).toContain('$250.00');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns a graceful budgetError instead of an uncaught rejection when getAuthHeadersImpl throws', async () => {
    const readFile = readFileFor({
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api' } },
      });
    const getAuthHeadersImpl = vi.fn().mockRejectedValue(new Error('keychain locked'));
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl });
    expect(result).toEqual({ budget: null, budgetError: 'keychain locked' });
  });

  it('AC1: CODEMIE_PROJECT env var selects the project row over personal row', async () => {
    // env: CODEMIE_PROJECT='my-project'; profile has no codeMieProject
    const projectRow = { project_name: 'my-project (cli)', current_spending: 5, total: 4, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 120, is_default: false };
    const personalRow = { project_name: 'me@x.com (cli)', current_spending: 1.78, total: 1.19, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true };
    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [projectRow, personalRow] } }),
    });
    const prevProject = process.env.CODEMIE_PROJECT;
    process.env.CODEMIE_PROJECT = 'my-project';
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });
      expect(result.budgetError).toBeNull();
      expect(result.budget?.text).toContain('$5.00');
    } finally {
      if (prevProject === undefined) delete process.env.CODEMIE_PROJECT;
      else process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('AC4: no CODEMIE_PROJECT, no profile.codeMieProject → is_default row selected', async () => {
    const projectRow = { project_name: 'some-project (cli)', current_spending: 5, total: 4, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 120, is_default: false };
    const personalRow = { project_name: 'me@x.com (cli)', current_spending: 1.78, total: 1.19, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true };
    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [projectRow, personalRow] } }),
    });
    const prevProject = process.env.CODEMIE_PROJECT;
    delete process.env.CODEMIE_PROJECT;
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });
      expect(result.budgetError).toBeNull();
      expect(result.budget?.text).toContain('$1.78');
    } finally {
      if (prevProject !== undefined) process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('AC9: profile with codeMieProject === null → budget is null (off CodeMie path unchanged)', async () => {
    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api', codeMieProject: null } },
    });
    const fetchImpl = vi.fn();
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: null, budgetError: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('AC9: profile with codeMieProject === null → budget is null even when cache is fresh', async () => {
    // The early-return guard must fire before the cache is consulted — a stale cache entry
    // written by a prior no-project session on the same profile must not be served once the
    // profile is explicitly opted out of CodeMie (codeMieProject: null).
    const readFile = readFileFor(
      {
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api', codeMieProject: null } },
      },
      // Fresh cache with matching project:''; would hit if the guard didn't fire first.
      { schema: 4, profile: 'default', project: '', ts: Date.now(), value: { text: 'stale budget', pct: 5 } }
    );
    const fetchImpl = vi.fn();
    const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl: vi.fn() });
    expect(result).toEqual({ budget: null, budgetError: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('profile.codeMieProject selects the project row when CODEMIE_PROJECT env var is absent', async () => {
    const projectRow = { project_name: 'my-project (cli)', current_spending: 5, total: 4, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 120, is_default: false };
    const personalRow = { project_name: 'me@x.com (cli)', current_spending: 1.78, total: 1.19, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true };

    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api', codeMieProject: 'my-project' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [projectRow, personalRow] } }),
    });

    const prevProject = process.env.CODEMIE_PROJECT;
    delete process.env.CODEMIE_PROJECT;
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });

      expect(result.budgetError).toBeNull();
      expect(result.budget?.text).toContain('$5.00');
    } finally {
      if (prevProject !== undefined) process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('workspace.codeMieProject is used when neither env var nor profile.codeMieProject is set', async () => {
    const projectRow = { project_name: 'ws-project (cli)', current_spending: 3, total: 2, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 100, is_default: false };
    const personalRow = { project_name: 'me@x.com (cli)', current_spending: 1.78, total: 1.19, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true };

    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x', codeMieProject: 'ws-project' },
      profiles: { default: { baseUrl: 'https://x/api' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [projectRow, personalRow] } }),
    });

    const prevProject = process.env.CODEMIE_PROJECT;
    delete process.env.CODEMIE_PROJECT;
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });

      expect(result.budgetError).toBeNull();
      expect(result.budget?.text).toContain('$3.00');
    } finally {
      if (prevProject !== undefined) process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('CODEMIE_PROJECT env var takes precedence over profile.codeMieProject', async () => {
    const envRow = { project_name: 'env-project (cli)', current_spending: 7, total: 5, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 140, is_default: false };
    const profileRow = { project_name: 'profile-project (cli)', current_spending: 2, total: 1, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 200, is_default: false };
    const personalRow = { project_name: 'me@x.com (cli)', current_spending: 1.78, total: 1.19, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 150, is_default: true };

    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api', codeMieProject: 'profile-project' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [envRow, profileRow, personalRow] } }),
    });

    const prevProject = process.env.CODEMIE_PROJECT;
    process.env.CODEMIE_PROJECT = 'env-project';
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });

      expect(result.budgetError).toBeNull();
      expect(result.budget?.text).toContain('$7.00');
    } finally {
      if (prevProject === undefined) delete process.env.CODEMIE_PROJECT;
      else process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('AC7 at resolveBudget level: no matching row → budget null, non-reauthenticate error (filtered to null by main)', async () => {
    // selectBudgetRow returns undefined → resolveBudget throws 'budget row not found' →
    // caught internally → budgetError set. main() only forwards 'reauthenticate', so the
    // status bar shows no segment and no error — this test pins the resolveBudget contract.
    const unrelatedRow = { project_name: 'other-project (cli)', current_spending: 5, total: 4, budget_reset_at: '2026-12-01T00:00:00Z', budget_limit: 120, is_default: false };

    const readFile = readFileFor({
      activeProfile: 'default',
      userEmail: 'me@x.com',
      workspace: { codeMieUrl: 'https://x' },
      profiles: { default: { baseUrl: 'https://x/api' } },
    });
    const getAuthHeadersImpl = vi.fn().mockResolvedValue({ cookie: 'a=b' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ data: { rows: [unrelatedRow] } }),
    });

    const prevProject = process.env.CODEMIE_PROJECT;
    process.env.CODEMIE_PROJECT = 'unknown-project';
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl, getAuthHeadersImpl });

      expect(result.budget).toBeNull();
      expect(result.budgetError).toBe('budget row not found');
    } finally {
      if (prevProject === undefined) delete process.env.CODEMIE_PROJECT;
      else process.env.CODEMIE_PROJECT = prevProject;
    }
  });

  it('AC8: cache miss when same profile but different project', async () => {
    // A fresh cache written for project 'proj-a' must not be used when the session is on 'proj-b'
    const readFile = readFileFor(
      {
        activeProfile: 'default',
        userEmail: 'me@x.com',
        workspace: { codeMieUrl: 'https://x' },
        profiles: { default: { baseUrl: 'https://x/api' } },
      },
      // Cache entry written for 'proj-a'
      { schema: 4, profile: 'default', project: 'proj-a', ts: Date.now(), value: { text: 'stale', pct: 5 } }
    );
    const getAuthHeadersImpl = vi.fn().mockResolvedValue(null); // force reauthenticate on cache miss
    const prevProject = process.env.CODEMIE_PROJECT;
    process.env.CODEMIE_PROJECT = 'proj-b'; // different project
    try {
      const result = await resolveBudget({ readFile, writeFile: vi.fn(), fetchImpl: vi.fn(), getAuthHeadersImpl });
      // Should have missed the cache and attempted a live fetch (which fails with 'reauthenticate')
      expect(result).toEqual({ budget: null, budgetError: 'reauthenticate' });
    } finally {
      if (prevProject === undefined) delete process.env.CODEMIE_PROJECT;
      else process.env.CODEMIE_PROJECT = prevProject;
    }
  });
});

describe('isMainModule', () => {
  // Build the file URL from a real, platform-resolved absolute path (via pathToFileURL)
  // rather than hardcoding POSIX-style "file:///..." strings, so this test is symmetric
  // on Windows too — fileURLToPath() decodes to a backslash-separated path there.
  it('matches when the raw path equals the decoded file URL', () => {
    const scriptPath = resolve('Users', 'me', 'script.mjs');
    expect(isMainModule(scriptPath, pathToFileURL(scriptPath).href)).toBe(true);
  });

  it('matches even when the path contains spaces (percent-encoded in the URL)', () => {
    const scriptPath = resolve('Users', 'John Doe', '.claude', 'codemie-budget-status.js');
    expect(isMainModule(scriptPath, pathToFileURL(scriptPath).href)).toBe(true);
  });

  it('returns false for a different path', () => {
    const scriptPath = resolve('Users', 'me', 'script.mjs');
    const otherPath = resolve('Users', 'me', 'other.mjs');
    expect(isMainModule(otherPath, pathToFileURL(scriptPath).href)).toBe(false);
  });

  it('returns false when argv1 is falsy', () => {
    const url = pathToFileURL(resolve('Users', 'me', 'script.mjs')).href;
    expect(isMainModule('', url)).toBe(false);
    expect(isMainModule(undefined, url)).toBe(false);
  });
});

// statusline.ts is now a normal, type-checked, linted TS source file — but these tests remain the
// sole *behavioral* gate on the pricing path (an engine that overrides Claude Code's own reported
// spend, which typechecking and linting alone can't catch a logic error in).
describe('lookupRate', () => {
  const TABLE = {
    'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2 },
    'claude-sonnet-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
    'claude-opus-4-6': { input: 20, output: 100, cacheRead: 2, cacheWrite: 25 },
    'claude-smart-router': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    'gemini-3.7-flash': { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2.5 },
    _meta: { note: 'must never be matched as a model id' },
  };

  it('matches an exact id', () => {
    expect(lookupRate(TABLE, 'claude-sonnet-5')?.input).toBe(3);
  });

  it('prices a dotted table key, whose dots the id-side folding would otherwise never match', () => {
    // The id is folded to dashes before lookup; folding only one side made all 14 dotted keys in the
    // shipped rate card unreachable, so those turns silently priced at $0.
    expect(lookupRate(TABLE, 'gemini-3.7-flash')?.input).toBe(2);
  });

  it('prices the router alias that motivated transcript-based costing', () => {
    expect(lookupRate(TABLE, 'claude-smart-router')?.output).toBe(5);
  });

  it('resolves a Bedrock ARN back to its bare model id', () => {
    expect(lookupRate(TABLE, 'converse/eu.anthropic.claude-haiku-4-5-20251001-v1:0')?.input).toBe(1);
  });

  it('resolves the combined bedrock/converse/ prefix, matching resolvePrice()', () => {
    expect(lookupRate(TABLE, 'bedrock/converse/us.anthropic.claude-haiku-4-5-20251001-v1:0')?.input).toBe(1);
  });

  it('is case-insensitive about the incoming id', () => {
    expect(lookupRate(TABLE, 'Claude-Sonnet-5')?.input).toBe(3);
  });

  it('resolves a dated snapshot id to its unsuffixed row, but never matches mid-token', () => {
    expect(lookupRate(TABLE, 'claude-haiku-4-5-20251001')?.input).toBe(1); // snapshot suffix stripped
    expect(lookupRate(TABLE, 'notclaude-sonnet-5x')).toBeNull();
  });

  it('never matches a metadata key, and returns null for an unknown model', () => {
    expect(lookupRate(TABLE, '_meta')).toBeNull();
    expect(lookupRate(TABLE, 'some-other-vendor-model')).toBeNull();
    expect(lookupRate(null, 'claude-sonnet-5')).toBeNull();
  });

  it('returns null for an unpriced model, with no family/tier fallback to a same-tier row', () => {
    // claude-opus-6 shares no version segment with claude-opus-4-6 and has no snapshot suffix to
    // strip — the removed claudeTierFallback would have matched it to the opus row anyway.
    expect(lookupRate(TABLE, 'claude-opus-6')).toBeNull();
  });

  it('resolves a Vertex `@`-dated id to its snapshot-stripped row, matching resolvePrice()', () => {
    // '@' folds to '-' during canonicalization, so 'claude-opus-4-6@20260205' canonicalizes to
    // 'claude-opus-4-6-20260205', which then resolves via the snapshot-suffix-stripped exact match.
    expect(lookupRate(TABLE, 'claude-opus-4-6@20260205')).toEqual(TABLE['claude-opus-4-6']);
  });

  it('leaves a key unpriced when two table keys fold together with different rates', () => {
    const ambiguous = {
      'gemini-3.7-flash': { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2.5 },
      'gemini-3-7-flash': { input: 999, output: 4, cacheRead: 0.2, cacheWrite: 2.5 },
    };
    expect(lookupRate(ambiguous, 'gemini-3.7-flash')).toBeNull();
  });

  const REORDER_TABLE = {
    ...TABLE,
    'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
    'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  };

  it.each([
    'claude-4-5-sonnet',
    'claude-4-5-sonnet-vertex',
  ])('reorders version-first %s to the family-first claude-sonnet-4-5 row', (modelId) => {
    expect(lookupRate(REORDER_TABLE, modelId)).toEqual(REORDER_TABLE['claude-sonnet-4-5']);
  });

  it('still resolves the existing old-style claude-3-5-sonnet key unchanged, without reordering', () => {
    expect(lookupRate(REORDER_TABLE, 'claude-3-5-sonnet')).toEqual(REORDER_TABLE['claude-3-5-sonnet']);
  });
});

// The statusline and the analytics report must price the same observed id identically. The table
// here is the one statusline-installer.ts actually deploys (priceTable(), JSON round-tripped), and
// the rates compared are exactly the fields messageCost() reads.
describe('lookupRate parity with resolvePrice', () => {
  const DEPLOYED = JSON.parse(JSON.stringify(priceTable()));
  const RUNTIME_CARD = rateCardFromLiteLlm(loadLiteLlmPrices().rows);
  const ratesOf = (rate) => rate && {
    input: rate.input,
    output: rate.output,
    cacheRead: rate.cacheRead,
    cacheCreation: rate.cacheCreation,
    cacheWrite1h: rate.cacheWrite1h,
  };

  it.each([
    'converse/eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    'bedrock/converse/us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'bedrock/us.anthropic.claude-sonnet-4-5',
    'global.anthropic.claude-opus-4-6-v1:0',
    'Converse/EU.Anthropic.Claude-Haiku-4-5-20251001-v1:0',
    'bedrock/converse/qwen.qwen3-coder-480b-a35b-v1:0',
    'converse/qwen.qwen3-coder-30b-a3b-v1:0',
    'claude-opus-4-6@20260205',
    'claude-4-5-sonnet',
    'claude-4-5-sonnet-vertex',
    'claude-3-5-sonnet',
    'claude-sonnet-4-5-20250929',
    'moonshotai.kimi-k2.5',
    'qwen.qwen3-coder-480b-a35b-v1',
    'openai.gpt-4o',
    'openai/gpt-4o-mini',
    'azure/gpt-4o',
    'gpt-4o-2024-05-13',
    'kimi-code/kimi-for-coding',
    'claude-smart-router',
    'Claude-Sonnet-4-5',
    'claude-opus-6',
    'some-other-vendor-model',
    'gpt-4o-v1:0',
  ])('prices %s the same as resolvePrice()', (modelId) => {
    expect(ratesOf(lookupRate(DEPLOYED, modelId))).toEqual(ratesOf(resolvePrice(modelId)?.price ?? null));
    // The card the statusline builds at run time from the same LiteLLM file prices it the same way.
    expect(ratesOf(lookupRate(RUNTIME_CARD, modelId))).toEqual(ratesOf(resolvePrice(modelId)?.price ?? null));
  });

  it.each([
    'bedrock/converse/us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'bedrock/converse/eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    'converse/eu.anthropic.claude-haiku-4-5-20251001-v1:0',
  ])('prices the regional Bedrock id %s at its regional row (1.1x global)', (modelId) => {
    expect(lookupRate(RUNTIME_CARD, modelId)?.input).toBeCloseTo(1.1, 10);
    expect(lookupRate(RUNTIME_CARD, 'claude-haiku-4-5')?.input).toBeCloseTo(1, 10);
  });
});

describe('canonicalizeModelId', () => {
  it('strips the moonshotai. vendor prefix and folds the dotted remainder to dashes', () => {
    expect(canonicalizeModelId('moonshotai.kimi-k2.5')).toBe('kimi-k2-5');
  });

  it('strips the qwen. vendor prefix', () => {
    expect(canonicalizeModelId('qwen.qwen3-coder-480b-a35b-v1')).toBe('qwen3-coder-480b-a35b-v1');
  });
});

describe('computeSessionCost', () => {
  const TRANSCRIPT = '/p/sess.jsonl';
  // Derived with the same path.dirname/basename/join computeSessionCost itself uses (not a
  // hardcoded '/'-joined literal) so this matches on Windows too, where path.join joins with
  // '\' regardless of the input's own separator style — a literal here silently never matched
  // and made every subagent-transcript lookup miss.
  const SUBAGENT_DIR = join(dirname(TRANSCRIPT), basename(TRANSCRIPT, '.jsonl'), 'subagents');
  const PRICES = {
    'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2 },
    'claude-sonnet-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  };

  const row = (id: string, model: string, usage: Record<string, unknown>) =>
    JSON.stringify({ message: { id, model, usage } });

  /** Wires the injectable seam: files by path, an optional subagent listing, and a always-miss cache. */
  const deps = (files: Record<string, string>, subagents: string[] = []) => ({
    readPrices: async () => PRICES,
    readDir: async (dir: string) => {
      if (dir === SUBAGENT_DIR && subagents.length) return subagents;
      throw new Error('ENOENT');
    },
    readFile: async (p: string) => {
      if (p in files) return files[p];
      throw new Error('ENOENT'); // covers the cost cache too, so every case recomputes
    },
    writeFile: async () => undefined,
    stat: async (p: string) => {
      if (p in files) return { size: files[p].length, mtimeMs: 1 };
      throw new Error('ENOENT');
    },
  });

  it('reports an exact zero when the transcript does not exist yet', async () => {
    // Claude Code writes the transcript lazily; a session that has not billed anything has no file.
    // Treating that as unpriceable marked every fresh session `~$0.0000` — an estimate of nothing.
    expect(await computeSessionCost(TRANSCRIPT, deps({}))).toEqual({ cost: 0, exact: true });
  });

  it('reports an exact zero for a transcript with no usage rows', async () => {
    const files = { [TRANSCRIPT]: JSON.stringify({ message: { role: 'user', content: 'hi' } }) };
    expect(await computeSessionCost(TRANSCRIPT, deps(files))).toEqual({ cost: 0, exact: true });
  });

  it('counts a message once even though Claude Code repeats it per streaming update', async () => {
    // One assistant message is appended several times carrying identical usage; summing the lines
    // multi-counts it. 16 rows for 7 messages was observed on a real session.
    const usage = { input_tokens: 1_000_000, output_tokens: 0 };
    const files = {
      [TRANSCRIPT]: [row('msg_1', 'claude-sonnet-5', usage), row('msg_1', 'claude-sonnet-5', usage), row('msg_1', 'claude-sonnet-5', usage)].join('\n'),
    };
    expect((await computeSessionCost(TRANSCRIPT, deps(files)))!.cost).toBeCloseTo(3, 10);
  });

  it('adds subagent transcripts, which live outside the main file entirely', async () => {
    // Subagents bill against the session but are written to <sessionId>/subagents/*.jsonl with no
    // isSidechain row in the main transcript. Omitting them lost 79% of one session's real spend.
    const files = {
      [TRANSCRIPT]: row('msg_main', 'claude-sonnet-5', { input_tokens: 1_000_000, output_tokens: 0 }),
      // path.join, not a '/'-joined template literal — see SUBAGENT_DIR's own comment above.
      [join(SUBAGENT_DIR, 'agent-a.jsonl')]: row('msg_a', 'claude-haiku-4-5', { input_tokens: 1_000_000, output_tokens: 0 }),
      [join(SUBAGENT_DIR, 'agent-b.jsonl')]: row('msg_b', 'claude-haiku-4-5', { output_tokens: 1_000_000 }),
    };
    const result = await computeSessionCost(TRANSCRIPT, deps(files, ['agent-a.jsonl', 'agent-b.jsonl', 'notes.txt']));
    expect(result!.cost).toBeCloseTo(3 + 1 + 5, 10);
    expect(result!.exact).toBe(true);
  });

  it('bills 1-hour cache writes at the 1h rate, not the 5-minute one', async () => {
    // CodeMie sets ENABLE_PROMPT_CACHING_1H=1, so this is the common path, and the two rates differ
    // ($6/M vs $3.75/M on sonnet). Pricing the flat field instead undercounts real spend.
    const files = {
      [TRANSCRIPT]: row('msg_1', 'claude-sonnet-5', {
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
      }),
    };
    expect((await computeSessionCost(TRANSCRIPT, deps(files)))!.cost).toBeCloseTo(6, 10);
  });

  it('prices 1h writes at the 5m rate (not 1.6x) when the row has no 1h rate', async () => {
    const files = {
      [TRANSCRIPT]: row('msg_1', 'claude-no-1h', {
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
      }),
    };
    const result = await computeSessionCost(TRANSCRIPT, {
      ...deps(files),
      readPrices: async () => ({ 'claude-no-1h': { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 } }),
    });
    expect(result!.cost).toBeCloseTo(3.75, 10);
  });

  it('charges cache reads at the input rate when the row has no cache-read rate', async () => {
    const files = { [TRANSCRIPT]: row('msg_1', 'claude-no-read', { cache_read_input_tokens: 1_000_000 }) };
    const result = await computeSessionCost(TRANSCRIPT, {
      ...deps(files),
      readPrices: async () => ({ 'claude-no-read': { input: 3, output: 15, cacheCreation: 3.75 } }),
    });
    expect(result!.cost).toBeCloseTo(3, 10);
  });

  it('treats a row with no input rate as unpriced, not free', async () => {
    const files = {
      [TRANSCRIPT]: [
        row('msg_1', 'claude-sonnet-5', { input_tokens: 1_000_000 }),
        row('msg_2', 'claude-no-input', { output_tokens: 1_000_000 }),
      ].join('\n'),
    };
    const result = await computeSessionCost(TRANSCRIPT, {
      ...deps(files),
      readPrices: async () => ({ ...PRICES, 'claude-no-input': { output: 15 } }),
    });
    expect(result!.exact).toBe(false);
    expect(result!.cost).toBeCloseTo(3, 10);
  });

  it('falls back to the flat cache-creation field when the split is absent or zeroed', async () => {
    const files = {
      [TRANSCRIPT]: row('msg_1', 'claude-sonnet-5', {
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      }),
    };
    expect((await computeSessionCost(TRANSCRIPT, deps(files)))!.cost).toBeCloseTo(3.75, 10);
  });

  it('prefers the routed model over the requested one', async () => {
    const files = {
      [TRANSCRIPT]: JSON.stringify({
        message: {
          id: 'msg_1',
          model: 'claude-smart-router',
          'x-codemie-routed-model': 'claude-haiku-4-5',
          usage: { output_tokens: 1_000_000 },
        },
      }),
    };
    expect((await computeSessionCost(TRANSCRIPT, deps(files)))!.cost).toBeCloseTo(5, 10);
  });

  it('marks the total an estimate when a model has no rate, rather than silently undercounting', async () => {
    const files = {
      [TRANSCRIPT]: [
        row('msg_1', 'claude-sonnet-5', { input_tokens: 1_000_000 }),
        row('msg_2', 'some-unpriced-model', { input_tokens: 1_000_000 }),
      ].join('\n'),
    };
    const result = await computeSessionCost(TRANSCRIPT, deps(files));
    expect(result!.exact).toBe(false);
    expect(result!.cost).toBeCloseTo(3, 10); // the priced row still counts
  });

  it('survives a torn final line while Claude Code is mid-write', async () => {
    const files = {
      [TRANSCRIPT]: `${row('msg_1', 'claude-sonnet-5', { input_tokens: 1_000_000 })}\n{"message":{"id":"msg_2","usa`,
    };
    expect((await computeSessionCost(TRANSCRIPT, deps(files)))!.cost).toBeCloseTo(3, 10);
  });

  it('falls back to Claude Code’s own figure only when the rate card is unavailable', async () => {
    const base = deps({ [TRANSCRIPT]: row('msg_1', 'claude-sonnet-5', { input_tokens: 1 }) });
    const result = await computeSessionCost(TRANSCRIPT, {
      ...base,
      readPrices: async () => { throw new Error('no rate card'); },
    });
    expect(result).toBeNull();
  });

  it('returns null without touching the disk when there is no transcript path', async () => {
    const readFile = vi.fn();
    expect(await computeSessionCost('', { readFile } as never)).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reuses a cached total when every source is byte-for-byte unchanged', async () => {
    // Without this the whole transcript plus every subagent file is re-read and re-parsed on every
    // render, growing without bound with session length.
    const content = row('msg_1', 'claude-sonnet-5', { input_tokens: 1_000_000 });
    const files = { [TRANSCRIPT]: content };
    const base = deps(files);
    const cache: Record<string, string> = {};
    const readFile = vi.fn(async (p: string) => {
      if (p in cache) return cache[p];
      return base.readFile(p);
    });
    const io = {
      ...base,
      readFile,
      writeFile: async (p: string, body: string) => { cache[p] = body; },
    };

    const first = await computeSessionCost(TRANSCRIPT, io as never);
    const transcriptReads = readFile.mock.calls.filter(([p]) => p === TRANSCRIPT).length;
    const second = await computeSessionCost(TRANSCRIPT, io as never);

    expect(second).toEqual(first);
    expect(readFile.mock.calls.filter(([p]) => p === TRANSCRIPT).length).toBe(transcriptReads);
  });

  it('recomputes when a source changes size, so an appended turn is never missed', async () => {
    const files = { [TRANSCRIPT]: row('msg_1', 'claude-sonnet-5', { input_tokens: 1_000_000 }) };
    const cache: Record<string, string> = {};
    const io = {
      readPrices: async () => PRICES,
      readDir: async () => { throw new Error('ENOENT'); },
      readFile: async (p: string) => {
        if (p in cache) return cache[p];
        if (p in files) return files[p];
        throw new Error('ENOENT');
      },
      writeFile: async (p: string, body: string) => { cache[p] = body; },
      stat: async (p: string) => {
        if (p in files) return { size: files[p].length, mtimeMs: 1 };
        throw new Error('ENOENT');
      },
    };

    const first = await computeSessionCost(TRANSCRIPT, io as never);
    files[TRANSCRIPT] += `\n${row('msg_2', 'claude-sonnet-5', { input_tokens: 1_000_000 })}`;
    const second = await computeSessionCost(TRANSCRIPT, io as never);

    expect(first!.cost).toBeCloseTo(3, 10);
    expect(second!.cost).toBeCloseTo(6, 10);
  });
});

describe('rateCardFromLiteLlm', () => {
  it('converts LiteLLM per-token rows to per-1M rates and merges CodeMie rows', () => {
    const card = rateCardFromLiteLlm({
      'claude-x': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_read_input_token_cost: 3e-7, mode: 'chat' },
      'claude-embed': { input_cost_per_token: 1e-6, mode: 'embedding' },
    });
    expect(card['claude-x'].input).toBeCloseTo(3, 12);
    expect(card['claude-x'].cacheCreation).toBeUndefined();
    expect(card['claude-embed']).toBeUndefined();
    expect(card['claude-smart-router'].output).toBeCloseTo(5, 12);
  });

  it('prices the packed fallback rows the same as the unpacked file', () => {
    const rows = Object.fromEntries(
      Object.entries(loadLiteLlmPrices().rows).filter(([key]) => /claude|anthropic/i.test(key)),
    );
    const fromPacked = rateCardFromLiteLlm(unpackLiteLlmRows(JSON.parse(JSON.stringify(packLiteLlmRows(rows)))));
    expect(fromPacked).toEqual(rateCardFromLiteLlm(rows));
  });
});
