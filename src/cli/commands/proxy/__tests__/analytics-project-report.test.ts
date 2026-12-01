/**
 * analyticsProjectLines(): the analytics-project line, the no-project warning, the connect hint and the folders whose consent
 * covers the analytics project; nothing without a connected analytics connector.
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  coldStartTarget: vi.fn(),
  analyticsProjectOf: vi.fn(),
  currentEvidenceIdentity: vi.fn(),
  listConsents: vi.fn(),
  hasActiveAnalyticsConnector: vi.fn(),
  countUnresolvedStarts: vi.fn(),
}));
vi.mock('@/agents/core/evidence/unresolved-start.js', () => ({ countUnresolvedStarts: mocks.countUnresolvedStarts }));
vi.mock('../analytics-connectors.js', () => ({ hasActiveAnalyticsConnector: mocks.hasActiveAnalyticsConnector }));
vi.mock('../cold-start-target.js', () => ({ coldStartTarget: mocks.coldStartTarget }));
vi.mock('@/utils/config.js', () => ({ ConfigLoader: { analyticsProjectOf: mocks.analyticsProjectOf } }));
vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: mocks.currentEvidenceIdentity }));
vi.mock('@/agents/core/evidence/consent-store.js', () => ({ listConsents: mocks.listConsents, ALL_FOLDERS: '*' }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn() } }));

const { analyticsProjectFindings, analyticsProjectLines } = await import('../analytics-project-report.js');
const { ConfigurationError } = await import('@/utils/errors.js');

const own = { owner_hash: 'o', api_identity: 'a' };
const entry = (folder: string, project: string, extra: Record<string, unknown> = {}) => ({ ...own, folder, project, id: 'x', ...extra });

describe('analyticsProjectLines', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'work', state: {} });
    mocks.analyticsProjectOf.mockImplementation(async (name: string) => (name === 'work' ? 'P' : undefined));
    mocks.currentEvidenceIdentity.mockResolvedValue(own);
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [] });
    mocks.hasActiveAnalyticsConnector.mockResolvedValue(true);
    mocks.countUnresolvedStarts.mockResolvedValue(0);
  });

  it('an unreadable or unparsable global config is reported as an unknown project, with the session starts held for it', async () => {
    mocks.analyticsProjectOf.mockRejectedValue(new ConfigurationError('Global config does not parse'));
    mocks.countUnresolvedStarts.mockResolvedValue(2);
    const findings = await analyticsProjectFindings();
    expect(findings).toEqual([{ level: 'warn', message: expect.stringMatching(/^Analytics project: unknown \(Global config does not parse\).*2 session start\(s\) held/) }]);
    expect(mocks.listConsents).not.toHaveBeenCalled();

    mocks.countUnresolvedStarts.mockResolvedValue(0);
    expect((await analyticsProjectLines())[0]).not.toMatch(/held/);
  });

  it('with no analytics connector connected, reports nothing and reads no credentials', async () => {
    mocks.hasActiveAnalyticsConnector.mockResolvedValue(false);
    mocks.analyticsProjectOf.mockResolvedValue(undefined);
    expect(await analyticsProjectLines()).toEqual([]);
    expect(mocks.currentEvidenceIdentity).not.toHaveBeenCalled();
  });

  it('a project that is not Latin-1 text is a warning, not a list of covering folders', async () => {
    mocks.analyticsProjectOf.mockResolvedValue('Проєкт');
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [entry('/work/repo', 'epm-cdme')] });
    const findings = await analyticsProjectFindings();
    expect(findings[1]).toMatchObject({ level: 'warn', message: expect.stringMatching(/not Latin-1 .* no folder consent covers it/) });
    expect(findings).toHaveLength(2);
    expect(mocks.listConsents).not.toHaveBeenCalled();
  });

  it("prints the proxy profile's analytics project", async () => {
    expect(await analyticsProjectLines()).toEqual(['Analytics project: P (profile work)']);
    expect(mocks.analyticsProjectOf).toHaveBeenCalledWith('work');
  });

  it('an explicit profile is reported instead of the target', async () => {
    mocks.analyticsProjectOf.mockResolvedValue('Q');
    expect(await analyticsProjectLines({ profile: 'other' })).toEqual(['Analytics project: Q (profile other)']);
    expect(mocks.analyticsProjectOf).toHaveBeenCalledWith('other');
  });

  it("warns that sessions fall back to the folder's project when the profile has none (a repo-only profile included)", async () => {
    mocks.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'repo-only' });
    const lines = await analyticsProjectLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/profile repo-only/);
    expect(lines[0]).toMatch(/fall back to the folder's project/);
  });

  it('with no proxy state and no connection record, adds the connect hint', async () => {
    mocks.coldStartTarget.mockResolvedValue({ kind: 'cwd', profile: 'work' });
    const lines = await analyticsProjectLines();
    expect(lines[0]).toBe('Analytics project: P (profile work)');
    expect(lines.some((l) => l.endsWith('— run: codemie proxy connect --profile <yours>'))).toBe(true);
  });

  it('names a consented folder whose project differs as covering the analytics project; matching and all-folders entries are quiet', async () => {
    mocks.listConsents.mockResolvedValue({
      kind: 'ok',
      entries: [entry('/work/repo', 'epm-cdme'), entry('/work/mine', 'p'), entry('*', '*', { all_folders: true })],
    });
    const findings = await analyticsProjectFindings();
    expect(findings).toHaveLength(2);
    expect(findings[1]).toEqual({
      level: 'ok',
      message: 'Consent for /work/repo (granted for project epm-cdme) covers the analytics project P',
    });
    expect(mocks.listConsents).toHaveBeenCalledWith(own);
  });

  it('signed out or local mode: no consent lines, and a local-mode daemon reports nothing', async () => {
    mocks.currentEvidenceIdentity.mockResolvedValue(null);
    expect(await analyticsProjectLines()).toEqual(['Analytics project: P (profile work)']);
    mocks.coldStartTarget.mockResolvedValue(undefined);
    expect(await analyticsProjectLines()).toEqual([]);
  });

  it('never throws', async () => {
    mocks.coldStartTarget.mockRejectedValue(new Error('boom'));
    expect(await analyticsProjectLines()).toEqual([]);
  });
});
