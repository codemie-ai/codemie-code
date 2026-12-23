/**
 * `codemie proxy analytics resend`: identity requirement, Claude-only guard, the header and session list it shows, the
 * question it asks, and the summary of a release run. The release itself is covered by
 * otlp-spool/__tests__/work-consent-publication.test.ts and hold-release.test.ts.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';

const identityMock = vi.fn();
const releaseMock = vi.fn();
const readStateMock = vi.fn();
const aliveMock = vi.fn();
const storedMock = vi.fn();
const choiceMock = vi.fn();
const promptMock = vi.fn();
const nonInteractiveMock = vi.fn();

vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: identityMock }));
vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/hold-release.js', () => ({ releaseHeldSessions: releaseMock }));
vi.mock('../daemon-manager.js', async (orig) => ({
  ...(await orig<typeof import('../daemon-manager.js')>()),
  readState: readStateMock,
  isDaemonAlive: aliveMock,
}));
vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', async (orig) => ({
  ...(await orig<typeof import('@/cli/commands/shared/analytics-collection/stored-destination.js')>()),
  readStoredDestination: storedMock,
  readBackgroundChoice: choiceMock,
}));
vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));
vi.mock('@/utils/interactive.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/interactive.js')>()),
  isNonInteractiveEnvironment: nonInteractiveMock,
}));

const backgroundDestinationMock = vi.fn();
vi.mock('@/cli/commands/shared/analytics-collection/destination.js', async (orig) => ({
  ...(await orig<typeof import('@/cli/commands/shared/analytics-collection/destination.js')>()),
  backgroundDestination: backgroundDestinationMock,
}));

const id = { api_identity: 'https://api.example.com', owner_hash: 'o'.repeat(64) };
/** The background destination of a signed-in login (the legacy one built from the recorded profile, or a stored one). */
const SIGNED_IN = { project: 'p', environmentUrl: 'https://env.example.com/code-assistant-api', owner: 'dev@example.com', source: 'background' as const };
/** The identity the stamp keys `SIGNED_IN`'s login with: the one `requireIdentity` accepts for that destination. */
async function identityOf(destination: { project: string; environmentUrl: string; owner: string }): Promise<typeof id> {
  const { answerKeyOf } = await import('@/agents/core/evidence/project-consent.js');
  const { api_identity, owner_hash } = answerKeyOf(destination);
  return { api_identity, owner_hash };
}
const HELD = 'work_consent_required';
const STORED = {
  kind: 'stored',
  value: { project: 'proj-a', environmentUrl: 'https://env.example.com/code-assistant-api', owner: 'dev@example.com', loginUrl: 'https://env.example.com', savedAt: 1 },
};

type Result = { sessionId: string; reason: string; outcome: string; detail?: string; project?: string; folder?: string };

/** A release whose dry run reports `held`; a real run releases each named id that is releasable in `held` now. */
function holding(held: () => Result[]): void {
  releaseMock.mockImplementation(async (_identity: unknown, options: { dryRun?: boolean; sessionIds?: readonly string[] } = {}) => {
    const now = held();
    if (options.dryRun) return now;
    return now
      .filter((r) => !options.sessionIds || options.sessionIds.includes(r.sessionId))
      .map(({ sessionId, reason, outcome, detail }) => ({ sessionId, reason, outcome, ...(detail ? { detail } : {}) }));
  });
}

describe('proxy analytics resend', () => {
  let out: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    identityMock.mockReset().mockResolvedValue(id);
    releaseMock.mockReset().mockResolvedValue([]);
    backgroundDestinationMock.mockReset().mockResolvedValue(null);
    storedMock.mockReset().mockResolvedValue(STORED);
    choiceMock.mockReset().mockResolvedValue({ kind: 'project', value: STORED.value });
    promptMock.mockReset().mockResolvedValue({ confirm: true });
    nonInteractiveMock.mockReset().mockReturnValue(false);
    readStateMock.mockReset().mockResolvedValue({ pid: 1, startedAt: '', port: 1 });
    aliveMock.mockReset().mockResolvedValue(true);
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
    err = vi.spyOn(console, 'error').mockImplementation(() => {});
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.exitCode = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    process.exitCode = 0;
  });

  const run = async (args: string[] = []) => {
    const { createProxyAnalyticsCommand } = await import('../analytics-command.js');
    await createProxyAnalyticsCommand().parseAsync(['resend', ...args], { from: 'user' });
  };
  const said = (spy: ReturnType<typeof vi.spyOn>) => stripVTControlCharacters(spy.mock.calls.flat().join('\n'));
  const realRuns = () => releaseMock.mock.calls.filter(([, options]) => !(options as { dryRun?: boolean } | undefined)?.dryRun);

  const TWO: Result[] = [
    { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-a', folder: '/work/repo' },
    { sessionId: 's2', reason: HELD, outcome: 'released', project: 'proj-b' },
  ];

  it('a terminal run shows the stored destination and each session with its project and folder, then asks', async () => {
    holding(() => TWO);
    await run();
    const text = said(out);
    expect(text).toContain('https://env.example.com/code-assistant-api');
    expect(text).toContain('dev@example.com');
    expect(text).toMatch(/s1.*proj-a.*\/work\/repo/);
    expect(text).toMatch(/s2.*proj-b.*unknown folder/);
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(text).toContain('Released 2 held sessions');
  });

  it('Confirm releases only the session ids shown', async () => {
    holding(() => TWO);
    await run();
    expect(realRuns()).toEqual([[id, { sessionIds: ['s1', 's2'] }]]);
  });

  it('Decline releases nothing', async () => {
    holding(() => TWO);
    promptMock.mockResolvedValue({ confirm: false });
    await run();
    expect(realRuns()).toEqual([]);
    expect(said(out)).not.toContain('Released');
  });

  it('a session held after the list was printed is not released by that Confirm', async () => {
    let listed = false;
    holding(() => (listed ? [...TWO, { sessionId: 'late', reason: HELD, outcome: 'released', project: 'proj-a' }] : TWO));
    promptMock.mockImplementation(async () => {
      listed = true;
      return { confirm: true };
    });
    await run();
    expect(realRuns()).toEqual([[id, { sessionIds: ['s1', 's2'] }]]);
    expect(said(out)).toContain('Released 2 held sessions');
  });

  it('--yes asks nothing and releases', async () => {
    holding(() => TWO);
    await run(['--yes']);
    expect(promptMock).not.toHaveBeenCalled();
    expect(realRuns()).toHaveLength(1);
    expect(said(stderr)).not.toContain('Deprecated');
  });

  it('unattended without --yes: prints the header, releases as before and writes the deprecation notice to stderr', async () => {
    holding(() => TWO);
    nonInteractiveMock.mockReturnValue(true);
    await run();
    expect(promptMock).not.toHaveBeenCalled();
    expect(said(out)).toContain('dev@example.com');
    expect(said(out)).toContain('Released 2 held sessions');
    expect(said(stderr)).toContain('Deprecated: codemie proxy analytics resend without --yes in a non-interactive run');
    expect(said(stderr)).toContain('codemie proxy analytics resend --yes');
    expect(said(out)).not.toContain('Deprecated');
  });

  it('registers the unattended deprecation with the plan\'s removal date', async () => {
    const { RESEND_UNATTENDED_DEPRECATION } = await import('../analytics-resend-command.js');
    const { listDeprecations, DEPRECATION_REMOVE_ON } = await import('@/cli/deprecation.js');
    expect(RESEND_UNATTENDED_DEPRECATION).toMatchObject({ kind: 'deprecated', removeOn: DEPRECATION_REMOVE_ON });
    expect(listDeprecations().some((e) => e.old === RESEND_UNATTENDED_DEPRECATION.old)).toBe(true);
  });

  it('no stored destination: says so and names codemie proxy connect', async () => {
    holding(() => TWO);
    storedMock.mockResolvedValue({ kind: 'none' });
    choiceMock.mockResolvedValue({ kind: 'none' });
    await run();
    expect(said(out)).toContain('No background destination is stored');
    expect(said(out)).toContain('codemie proxy connect');
  });

  it('the local folder as the background destination and no login: says so and releases nothing, naming no proxy connect or sign-in', async () => {
    holding(() => TWO);
    choiceMock.mockResolvedValue({ kind: 'local-folder' });
    storedMock.mockResolvedValue({ kind: 'none' });
    identityMock.mockResolvedValue(null);
    await run(['--yes']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(said(out)).toBe('The background destination is the local folder: the background proxy sends nothing to a CodeMie project. Nothing was released.');
    const shown = said(out) + said(err) + said(stderr);
    for (const step of ['codemie proxy connect', 'codemie profile login', 'Sign in']) expect(shown).not.toContain(step);
    expect(releaseMock.mock.calls).toEqual([]);
  });

  it('with no stored destination the segment of the background destination lookup is still walked (as in 0.17.5)', async () => {
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const signedIn = SIGNED_IN;
    const login = await identityOf(signedIn);
    identityMock.mockResolvedValue(login);
    storedMock.mockResolvedValue({ kind: 'none' });
    choiceMock.mockResolvedValue({ kind: 'none' });
    backgroundDestinationMock.mockResolvedValue(signedIn);
    holding(() => TWO);
    nonInteractiveMock.mockReturnValue(true);

    await run();
    const segment = spoolSegment(signedIn);
    expect(releaseMock.mock.calls).toEqual([
      [login, { segment, dryRun: true }],
      [login, { segment, sessionIds: ['s1', 's2'] }],
    ]);
  });

  it('walks the signed-in login\'s destination segment next to the spool root (CR-018)', async () => {
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const signedIn = SIGNED_IN;
    const login = await identityOf(signedIn);
    identityMock.mockResolvedValue(login);
    backgroundDestinationMock.mockResolvedValue(signedIn);
    holding(() => TWO);

    // The background destination's environment wins over the daemon's own sync API URL.
    readStateMock.mockResolvedValue({ pid: 1, startedAt: '', port: 1, syncApiUrl: 'https://sync.example.com/api' });
    await run(['--yes']);
    expect(releaseMock).toHaveBeenCalledWith(login, { segment: spoolSegment(signedIn), sessionIds: ['s1', 's2'] });

    // A destination with no environment (bound by its owner alone): the daemon's sync API URL names it.
    backgroundDestinationMock.mockResolvedValue({ ...signedIn, environmentUrl: '' });
    releaseMock.mockClear();
    await run(['--yes']);
    expect(releaseMock).toHaveBeenCalledWith(login, {
      segment: spoolSegment({ environmentUrl: 'https://sync.example.com/api', owner: 'dev@example.com' }),
      sessionIds: ['s1', 's2'],
    });
  });

  it('nothing held: says so and asks nothing', async () => {
    await run();
    expect(said(out)).toContain('Nothing to resend');
    expect(promptMock).not.toHaveBeenCalled();
    expect(realRuns()).toEqual([]);
  });

  it('nothing releasable: names each session it cannot release, asks nothing and releases nothing', async () => {
    holding(() => [
      { sessionId: 's2', reason: HELD, outcome: 'kept', detail: 'no_consent', project: 'proj-a' },
      { sessionId: 's3', reason: HELD, outcome: 'busy' },
    ]);
    await run();
    const text = said(out);
    expect(promptMock).not.toHaveBeenCalled();
    expect(realRuns()).toEqual([]);
    expect(text).toContain('s2: no consent covers its project');
    expect(text).toContain('s3: the proxy was sending it; run the command again');
    expect(text).toContain('codemie proxy analytics consent grant');
  });

  it('a mixed run names the released count, each session still held with its reason, and the grant hint', async () => {
    holding(() => [
      { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-a' },
      { sessionId: 's2', reason: HELD, outcome: 'kept', detail: 'no_consent', project: 'proj-a' },
    ]);
    await run(['--yes']);
    const text = said(out);
    expect(realRuns()).toEqual([[id, { sessionIds: ['s1'] }]]);
    expect(text).toContain('Released 1 held session.');
    expect(text).toContain('Not released: s2: no consent covers its project');
    expect(text).toContain('grant the consent for the project first, then run this again — run: codemie proxy analytics consent grant');
  });

  it('the reasons it gives carry no folder-consent wording', async () => {
    holding(() => [
      { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-a' },
      { sessionId: 's2', reason: HELD, outcome: 'kept', detail: 'no_consent', project: 'proj-a' },
    ]);
    await run(['--yes']);
    const text = said(out);
    expect(text).not.toContain('--all');
    expect(text).not.toMatch(/its project and folder|every folder/);
  });

  it('a stopped proxy: the release is kept and the start command is named', async () => {
    holding(() => [{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    aliveMock.mockResolvedValue(false);
    await run(['--yes']);
    expect(said(out)).toContain('codemie proxy start');
  });

  it('a proxy stopped by proxy stop (no daemon state) on a home without a stored destination: the recorded profile\'s login is asked for, and the release names the start command (EPMCDME-17925)', async () => {
    // The legacy destination: built from the recorded profile, with that profile's login.
    readStateMock.mockResolvedValue(null);
    storedMock.mockResolvedValue({ kind: 'none' });
    choiceMock.mockResolvedValue({ kind: 'none' });
    backgroundDestinationMock.mockResolvedValue(SIGNED_IN);
    identityMock.mockResolvedValue(await identityOf(SIGNED_IN));
    holding(() => [{ sessionId: 's1', reason: HELD, outcome: 'released' }]);
    await run(['--yes']);
    expect(identityMock).toHaveBeenCalledWith(SIGNED_IN, { recordedProfile: true });
    expect(process.exitCode ?? 0).toBe(0);
    expect(said(out)).toContain('Released 1 held session');
    expect(said(out)).toContain('codemie proxy start');
    expect(said(err)).not.toContain('Sign in');
  });

  it.each([
    ['another owner', (login: typeof id) => ({ ...login, owner_hash: 'b'.repeat(64) })],
    ['another backend', (login: typeof id) => ({ ...login, api_identity: 'https://other.example.com' })],
  ])('a login of %s than the background destination: exits 1, nothing changed, nothing released (EPMCDME-17925)', async (_label, other) => {
    backgroundDestinationMock.mockResolvedValue(SIGNED_IN);
    identityMock.mockResolvedValue(other(await identityOf(SIGNED_IN)));
    holding(() => TWO);
    await run(['--yes']);
    expect(process.exitCode).toBe(1);
    expect(said(err)).toContain('background destination changed while this command ran. Nothing was changed');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('a destination naming no owner cannot be confirmed as the account\'s: exits 1, nothing released', async () => {
    backgroundDestinationMock.mockResolvedValue({ ...SIGNED_IN, owner: '' });
    identityMock.mockResolvedValue(await identityOf(SIGNED_IN));
    holding(() => TWO);
    await run(['--yes']);
    expect(process.exitCode).toBe(1);
    expect(said(err)).toContain('Nothing was changed');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('the account or segment changed while the question was open: releases nothing and says so (EPMCDME-17925)', async () => {
    const other = { ...SIGNED_IN, owner: 'other@example.com' };
    backgroundDestinationMock.mockResolvedValue(SIGNED_IN);
    identityMock.mockResolvedValue(await identityOf(SIGNED_IN));
    holding(() => TWO);
    const otherLogin = await identityOf(other);
    promptMock.mockImplementation(async () => {
      // Another terminal reconnected to another account: destination and login both moved, consistently.
      backgroundDestinationMock.mockResolvedValue(other);
      identityMock.mockResolvedValue(otherLogin);
      return { confirm: true };
    });
    await run();
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(realRuns()).toEqual([]);
    expect(said(out)).toContain('The background destination changed while you answered. Nothing was released');
    expect(said(out)).not.toContain('Released');
  });

  it('an unchanged account and segment after the question: the shown sessions are released', async () => {
    backgroundDestinationMock.mockResolvedValue(SIGNED_IN);
    const login = await identityOf(SIGNED_IN);
    identityMock.mockResolvedValue(login);
    holding(() => TWO);
    await run();
    expect(backgroundDestinationMock).toHaveBeenCalledTimes(2);
    expect(realRuns()).toHaveLength(1);
    expect(said(out)).not.toContain('changed while you answered');
  });

  it('signed out: exits 1 and releases nothing', async () => {
    identityMock.mockResolvedValue(null);
    await run();
    expect(process.exitCode).toBe(1);
    expect(said(err)).toContain('codemie profile login');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('a Copilot connector is refused', async () => {
    await run(['--copilot-otlp']);
    expect(process.exitCode).toBe(1);
    expect(said(err)).toContain('only available for Claude Code');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('S3b CR-028: a session held in two places is counted once', async () => {
    // The same id in the spool root and in the signed-in segment: the releaser answers it once per place.
    holding(() => [
      { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-a', folder: '/work/repo' },
      { sessionId: 's1', reason: HELD, outcome: 'released', project: 'proj-a', folder: '/work/repo' },
    ]);
    await run();
    const text = said(out);
    expect(text.match(/s1: project proj-a/g)).toHaveLength(1);
    expect(text).toContain('This held session is');
    expect(promptMock.mock.calls[0]?.[0]).toEqual(expect.arrayContaining([expect.objectContaining({ message: 'Release 1 held session?' })]));
    expect(realRuns()).toEqual([[id, { sessionIds: ['s1'] }]]);
    expect(text).toContain('Released 1 held session.');
  });
});
