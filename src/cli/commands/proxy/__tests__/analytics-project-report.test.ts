/**
 * analyticsProjectFindings(): what status, doctor and `proxy start` say about the background destination — the stored
 * one by value, a home with only a connection record (not saved yet), one with neither (run connect), an unusable login
 * (held, `connect --profile`), the project's consent answer and the governed sessions waiting for it, and a running
 * older daemon. Nothing without a connected analytics connector.
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shellArg } from '@/utils/hint.js';

const mocks = vi.hoisted(() => ({
  coldStartTarget: vi.fn(),
  analyticsProjectOf: vi.fn(),
  currentEvidenceIdentity: vi.fn(),
  listConsents: vi.fn(),
  hasActiveAnalyticsConnector: vi.fn(),
  countUnresolvedStarts: vi.fn(),
  readStoredDestination: vi.fn(),
  readConnectionRecord: vi.fn(),
  readState: vi.fn(),
  readDaemonStatus: vi.fn(),
  isOlderDaemon: vi.fn(),
  resolveHookCredentials: vi.fn(),
  readAnswer: vi.fn(),
  summarizeSpoolDelivery: vi.fn(),
  projectSessionLines: vi.fn(),
  effectiveHeldRetentionMs: vi.fn(),
}));
vi.mock('../session-lines.js', () => ({ projectSessionLines: mocks.projectSessionLines, effectiveHeldRetentionMs: mocks.effectiveHeldRetentionMs }));
vi.mock('@/agents/core/evidence/unresolved-start.js', () => ({ countUnresolvedStarts: mocks.countUnresolvedStarts }));
vi.mock('../analytics-connectors.js', () => ({ hasActiveAnalyticsConnector: mocks.hasActiveAnalyticsConnector }));
vi.mock('../cold-start-target.js', () => ({ coldStartTarget: mocks.coldStartTarget }));
vi.mock('@/utils/config.js', () => ({ ConfigLoader: { analyticsProjectOf: mocks.analyticsProjectOf } }));
vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: mocks.currentEvidenceIdentity }));
vi.mock('@/agents/core/evidence/consent-store.js', () => ({ listConsents: mocks.listConsents, ALL_FOLDERS: '*' }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({
  readStoredDestination: mocks.readStoredDestination,
  storedDestinationPath: () => '/home/.codemie/background-destination.json',
}));
vi.mock('../daemon-manager.js', () => ({
  readConnectionRecord: mocks.readConnectionRecord,
  readState: mocks.readState,
  readDaemonStatus: mocks.readDaemonStatus,
  isOlderDaemon: mocks.isOlderDaemon,
}));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: mocks.resolveHookCredentials }));
vi.mock('@/agents/core/evidence/project-consent.js', () => ({
  readAnswer: mocks.readAnswer,
  projectConsentPath: () => '/home/.codemie/project-consent.json',
  answerKeyOf: (d: { project: string }) => ({ owner_hash: 'o', api_identity: 'a', project: d.project }),
}));
vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/delivery-summary.js', () => ({
  summarizeSpoolDelivery: mocks.summarizeSpoolDelivery,
}));

const { analyticsProjectFindings, analyticsProjectLines } = await import('../analytics-project-report.js');
const { ConfigurationError } = await import('@/utils/errors.js');

const own = { owner_hash: 'o', api_identity: 'a' };
const entry = (folder: string, project: string, extra: Record<string, unknown> = {}) => ({ ...own, folder, project, id: 'x', ...extra });
const STORED = { project: 'S', environmentUrl: 'https://codemie.example.com', owner: 'me@example.com', loginUrl: 'https://codemie.example.com', savedAt: 1 };
const RECORD = { profile: 'work' };
/** A session line of `projectSessionLines()`; only its state matters to the counts. */
const sessionLine = (id: string, state: string, extra: Record<string, unknown> = {}) =>
  ({ id, mode: 'project', project: 'S', environment: STORED.environmentUrl, lastDeliveryAt: null, state, ...extra });
const withLines = (...lines: Array<ReturnType<typeof sessionLine>>) => ({ lines, olderDaemon: false });

describe('analyticsProjectFindings: no destination stored (an upgraded home)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readStoredDestination.mockResolvedValue({ kind: 'none' });
    mocks.readConnectionRecord.mockResolvedValue(RECORD);
    mocks.readState.mockResolvedValue(null);
    mocks.readDaemonStatus.mockResolvedValue({ running: false, state: null });
    mocks.isOlderDaemon.mockResolvedValue(false);
    mocks.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'work', state: {} });
    mocks.analyticsProjectOf.mockImplementation(async (name: string) => (name === 'work' ? 'P' : undefined));
    mocks.currentEvidenceIdentity.mockResolvedValue(own);
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [] });
    mocks.hasActiveAnalyticsConnector.mockResolvedValue(true);
    mocks.countUnresolvedStarts.mockResolvedValue(0);
    mocks.readAnswer.mockResolvedValue('none');
    mocks.summarizeSpoolDelivery.mockResolvedValue({ pendingBytes: 0 });
    mocks.projectSessionLines.mockResolvedValue({ lines: [], olderDaemon: false });
  });

  it("with a connection record: the profile's project and that the destination is not saved yet (AC18)", async () => {
    const lines = await analyticsProjectLines();
    expect(lines[0]).toBe('Analytics project: P (profile work)');
    expect(lines[1]).toContain('destination not saved yet — run codemie proxy connect');
    expect(lines).toHaveLength(2);
  });

  it('an explicit profile is reported instead of the target', async () => {
    mocks.analyticsProjectOf.mockResolvedValue('Q');
    expect((await analyticsProjectLines({ profile: 'other' }))[0]).toBe('Analytics project: Q (profile other)');
    expect(mocks.analyticsProjectOf).toHaveBeenCalledWith('other');
  });

  it('an unreadable or unparsable global config is reported as an unknown project, with the session starts held for it', async () => {
    mocks.analyticsProjectOf.mockRejectedValue(new ConfigurationError('Global config does not parse'));
    mocks.countUnresolvedStarts.mockResolvedValue(2);
    const findings = await analyticsProjectFindings();
    expect(findings[0]).toEqual({ level: 'warn', message: expect.stringMatching(/^Analytics project: unknown \(Global config does not parse\).*2 session start\(s\) held/) });
    expect(mocks.listConsents).not.toHaveBeenCalled();
  });

  it("warns that sessions fall back to the folder's project when the profile has none", async () => {
    mocks.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'repo-only' });
    const lines = await analyticsProjectLines();
    expect(lines[0]).toMatch(/profile repo-only/);
    expect(lines[0]).toMatch(/fall back to the folder's project/);
  });

  it('with neither a record nor a stored destination: says to run connect and counts the held batches (AC18)', async () => {
    mocks.readConnectionRecord.mockResolvedValue(null);
    mocks.coldStartTarget.mockResolvedValue(undefined);
    mocks.projectSessionLines.mockResolvedValue(withLines(
      sessionLine('a', 'waiting_login'), sessionLine('b', 'waiting_login'), sessionLine('c', 'waiting_login'), sessionLine('d', 'not_sent')
    ));
    const lines = await analyticsProjectLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('run codemie proxy connect');
    expect(lines[0]).toContain('3 session(s) held');
    expect(lines[0]).not.toMatch(/Analytics project/);
    expect(mocks.analyticsProjectOf).not.toHaveBeenCalled();
  });

  it('a session read that failed is not reported as nothing held: the count is named as not read', async () => {
    mocks.readConnectionRecord.mockResolvedValue(null);
    mocks.coldStartTarget.mockResolvedValue(undefined);
    mocks.projectSessionLines.mockResolvedValue({ lines: [], olderDaemon: false, failed: true });
    const lines = await analyticsProjectLines();
    expect(lines[0]).toContain('(held sessions could not be counted)');
  });

  it('a session read that failed: the sessions waiting for consent are named as not counted', async () => {
    mocks.projectSessionLines.mockResolvedValue({ lines: [], olderDaemon: false, failed: true });
    const findings = await analyticsProjectFindings();
    expect(findings).toContainEqual({ level: 'warn', message: 'Governed sessions waiting for consent could not be counted' });
  });

  it('with no analytics connector connected, reports nothing and reads no credentials', async () => {
    mocks.hasActiveAnalyticsConnector.mockResolvedValue(false);
    expect(await analyticsProjectLines()).toEqual([]);
    expect(mocks.currentEvidenceIdentity).not.toHaveBeenCalled();
    expect(mocks.readStoredDestination).not.toHaveBeenCalled();
  });

  it('folder-only consents no longer cover the project for new sessions, which wait for consent: the grant command is named', async () => {
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [entry('/work/repo', 'epm-cdme'), entry('/work/mine', 'p')] });
    const findings = await analyticsProjectFindings();
    const consent = findings.find((f) => f.message.startsWith('Consent for project P'));
    expect(consent).toMatchObject({ level: 'warn', fix: { command: 'codemie proxy analytics consent grant' } });
    expect(consent?.message).toContain('folder consents no longer cover it for new sessions, which wait for consent');
    expect(findings.some((f) => /covers the analytics project/.test(f.message))).toBe(false);
  });

  it('with the proxy stopped, consent is read for the recorded profile\'s login, as consent grant writes it (EPMCDME-17925)', async () => {
    await analyticsProjectFindings();
    expect(mocks.currentEvidenceIdentity).toHaveBeenCalledWith(null, { recordedProfile: true });
  });

  it('an old all-folders agreement counts only while the project has no answer', async () => {
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [entry('*', '*', { all_folders: true })] });
    let consent = (await analyticsProjectFindings()).find((f) => f.message.startsWith('Consent for project P'));
    expect(consent).toMatchObject({ level: 'ok', message: expect.stringMatching(/all folders/) });

    mocks.readAnswer.mockResolvedValue({ ...own, project: 'P', answer: 'no', id: '0'.repeat(16), answered_at: 1 });
    consent = (await analyticsProjectFindings()).find((f) => f.message.startsWith('Consent for project P'));
    expect(consent?.message).toMatch(/^Consent for project P: no/);
  });

  it('governed sessions held for consent: their count and the grant command (AC9)', async () => {
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_consent'), sessionLine('b', 'waiting_consent')));
    const lines = await analyticsProjectLines();
    expect(lines.some((l) => l.includes('2 governed session(s) waiting for consent') && l.includes('codemie proxy analytics consent grant'))).toBe(true);
  });

  it('a project that is not Latin-1 text is a warning, not a consent line', async () => {
    mocks.analyticsProjectOf.mockResolvedValue('Проєкт');
    const findings = await analyticsProjectFindings();
    expect(findings.some((f) => f.level === 'warn' && /not Latin-1/.test(f.message))).toBe(true);
    expect(mocks.listConsents).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    mocks.coldStartTarget.mockRejectedValue(new Error('boom'));
    expect(await analyticsProjectLines()).toEqual([]);
  });
});

describe('analyticsProjectFindings: a stored destination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readStoredDestination.mockResolvedValue({ kind: 'stored', value: STORED });
    mocks.readConnectionRecord.mockResolvedValue(RECORD);
    mocks.readState.mockResolvedValue(null);
    mocks.readDaemonStatus.mockResolvedValue({ running: false, state: null });
    mocks.isOlderDaemon.mockResolvedValue(false);
    mocks.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'work', state: {} });
    mocks.analyticsProjectOf.mockResolvedValue('P');
    mocks.hasActiveAnalyticsConnector.mockResolvedValue(true);
    mocks.resolveHookCredentials.mockResolvedValue({ apiUrl: STORED.environmentUrl, email: STORED.owner });
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [] });
    mocks.readAnswer.mockResolvedValue({ ...own, project: 'S', answer: 'yes', id: '0'.repeat(16), answered_at: 1 });
    mocks.summarizeSpoolDelivery.mockResolvedValue({ pendingBytes: 0 });
    mocks.projectSessionLines.mockResolvedValue({ lines: [], olderDaemon: false });
  });

  it('shows the stored project and environment, whatever profile is passed (AC1, AC18)', async () => {
    const lines = await analyticsProjectLines({ profile: 'other' });
    expect(lines[0]).toBe('Analytics project: S (environment https://codemie.example.com)');
    expect(lines).toContain('Consent for project S: yes');
    expect(lines.some((l) => /not saved yet/.test(l))).toBe(false);
    expect(mocks.analyticsProjectOf).not.toHaveBeenCalled();
  });

  it("consent is read for the stored destination's own owner and environment, not the signed-in profile's", async () => {
    mocks.readAnswer.mockResolvedValue('none');
    mocks.listConsents.mockResolvedValue({ kind: 'ok', entries: [entry('/work/repo', 'x')] });
    const findings = await analyticsProjectFindings();
    expect(mocks.readAnswer).toHaveBeenCalledWith({ ...own, project: 'S' });
    expect(mocks.listConsents).toHaveBeenCalledWith(own);
    expect(mocks.currentEvidenceIdentity).not.toHaveBeenCalled();
    expect(findings.find((f) => f.message.startsWith('Consent for project S'))).toMatchObject({ level: 'warn' });
  });

  it("a login not usable for the destination: sessions are held, with the sign-in fix for the stored login address (AC1, EPMCDME-18451)", async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.projectSessionLines.mockResolvedValue(withLines(...['a', 'b', 'c', 'd'].map((id) => sessionLine(id, 'waiting_login', { owner: STORED.owner }))));
    const findings = await analyticsProjectFindings();
    const held = findings.find((f) => /held/.test(f.message));
    expect(held).toEqual({
      level: 'warn',
      message: `Background sessions are held (4 session(s) held): no login for environment ${STORED.environmentUrl} is signed in as ${STORED.owner}, the destination's owner, so they wait for ${STORED.owner}'s sign-in and are dropped 24h after they were held`,
      fix: { reason: `sign in as ${STORED.owner}`, command: `codemie profile login --url ${STORED.loginUrl}` },
    });
    expect(held?.fix?.command).not.toContain('proxy connect');
    expect(findings.some((f) => /other background session/.test(f.message))).toBe(false);
  });

  it('the printed line (restart, start, connect) names the cause and the account to sign in as, not only the owner (EPMCDME-18451)', async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_login', { owner: STORED.owner })));
    const line = (await analyticsProjectLines()).find((l) => /held/.test(l));
    expect(line).toContain(`no login for environment ${STORED.environmentUrl} is signed in as ${STORED.owner}`);
    expect(line).toContain(`wait for ${STORED.owner}'s sign-in`);
  });

  it('the held text names the retention the session lines use (the running daemon\'s window), not the 24h default (EPMCDME-18451)', async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_login', { owner: STORED.owner })));
    mocks.effectiveHeldRetentionMs.mockResolvedValueOnce(90 * 60_000);
    const held = (await analyticsProjectFindings()).find((f) => /held/.test(f.message));
    expect(held?.message).toContain('dropped 90m after they were held');
  });

  it("waiting sessions whose line records no account are not counted as the owner's: counted apart (EPMCDME-18451)", async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.projectSessionLines.mockResolvedValue(withLines(
      sessionLine('a', 'waiting_login', { owner: STORED.owner }),
      sessionLine('b', 'waiting_login', { command: 'codemie proxy connect' }),
      sessionLine('c', 'waiting_login', { command: 'codemie proxy connect' }),
    ));
    const findings = await analyticsProjectFindings();
    expect(findings.find((f) => /Background sessions are held/.test(f.message))?.message).toContain('(1 session(s) held)');
    expect(findings.find((f) => /other background session/.test(f.message))).toEqual({
      level: 'warn',
      message: '2 other background session(s) wait for a login whose account is not recorded',
      fix: { reason: 'see each session and its fix', command: 'codemie proxy analytics status' },
    });
  });

  it("sessions held under the owner's own login that is gone are not counted as waiting for a sign-in: reported apart (EPMCDME-18451)", async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.projectSessionLines.mockResolvedValue(withLines(
      sessionLine('a', 'waiting_login', { owner: STORED.owner }),
      sessionLine('b', 'not_sent', { reason: 'earlier_login', owner: STORED.owner }),
      sessionLine('c', 'not_sent', { reason: 'earlier_login', owner: 'someone-else@example.test' }),
    ));
    const findings = await analyticsProjectFindings();
    expect(findings.find((f) => /Background sessions are held/.test(f.message))?.message).toContain('(1 session(s) held)');
    expect(findings.some((f) => /other background session/.test(f.message))).toBe(false);
    expect(findings.find((f) => /no longer signed in/.test(f.message))).toEqual({
      level: 'warn',
      message: `1 background session(s) were held under ${STORED.owner}'s login that started them, which is no longer signed in: a new sign-in does not send them, and they are dropped 24h after they were held`,
      fix: { reason: 'see each session', command: 'codemie proxy analytics status' },
    });
  });

  it('a stored destination with a blank owner keeps the generic held text (EPMCDME-18451)', async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.readStoredDestination.mockResolvedValue({ kind: 'stored', value: { ...STORED, owner: '  ' } });
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_login')));
    const held = (await analyticsProjectFindings()).find((f) => /held/.test(f.message));
    expect(held).toEqual({
      level: 'warn',
      message: `Background sessions are held (1 session(s) held): no login for environment ${STORED.environmentUrl} is signed in as the destination's owner`,
      fix: { reason: "sign in as the destination's owner", command: `codemie profile login --url ${STORED.loginUrl}` },
    });
  });

  it('the held totals equal the counts of the session lines by state: one root, one segment and one pending session (AC1)', async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.readAnswer.mockResolvedValue('none');
    // The old sources disagree on purpose: the totals must come from the lines alone.
    mocks.summarizeSpoolDelivery.mockResolvedValue({ pendingBytes: 1, heldSessions: { work_consent_required: 9 } });
    mocks.projectSessionLines.mockResolvedValue(withLines(
      sessionLine('pending', 'waiting_login', { command: 'codemie profile login --url x', owner: STORED.owner }),
      sessionLine('root', 'waiting_consent', { environmentIsCurrent: true, reason: 'work_consent_required' }),
      sessionLine('segment', 'waiting_consent', { environment: 'https://other.example.com', reason: 'work_consent_required' }),
    ));
    const findings = await analyticsProjectFindings();
    expect(findings.find((f) => /Background sessions are held/.test(f.message))?.message).toContain('(1 session(s) held)');
    expect(findings.find((f) => /waiting for consent$/.test(f.message))?.message).toBe('2 governed session(s) waiting for consent');
  });

  it('the held-sessions fix strips control characters from the stored login address and quotes it as one shell word', async () => {
    mocks.resolveHookCredentials.mockResolvedValue(null);
    mocks.readStoredDestination.mockResolvedValue({ kind: 'stored', value: { ...STORED, loginUrl: 'https://codemie.example.com/\u001b[31mx' } });
    const held = (await analyticsProjectFindings()).find((f) => /held/.test(f.message));
    // Quoted for this platform's shell; the quoting itself is covered in hint.test.ts.
    expect(held?.fix?.command).toBe(`codemie profile login --url ${shellArg('https://codemie.example.com/[31mx')}`);
  });

  it('sessions waiting for consent after a stored yes are pointed at resend, not at grant (AC9)', async () => {
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_consent'), sessionLine('b', 'waiting_consent')));
    const waiting = (await analyticsProjectFindings()).find((f) => /waiting for consent/.test(f.message));
    expect(waiting).toMatchObject({ level: 'warn', fix: { command: 'codemie proxy analytics resend' } });
  });

  it.each([
    ['a stored no', { answer: 'no' }],
    ['no answer', undefined],
  ])('sessions waiting for consent with %s are pointed at grant (AC9)', async (_label, answer) => {
    mocks.readAnswer.mockResolvedValue(answer ? { ...own, project: 'S', id: '0'.repeat(16), answered_at: 1, ...answer } : 'none');
    mocks.projectSessionLines.mockResolvedValue(withLines(sessionLine('a', 'waiting_consent'), sessionLine('b', 'waiting_consent')));
    const waiting = (await analyticsProjectFindings()).find((f) => /waiting for consent/.test(f.message));
    expect(waiting?.fix?.command).toBe('codemie proxy analytics consent grant');
  });

  it('an unreadable stored destination names its file and shows no fallback project', async () => {
    mocks.readStoredDestination.mockResolvedValue({ kind: 'unreadable' });
    const lines = await analyticsProjectLines();
    expect(lines[0]).toContain('/home/.codemie/background-destination.json');
    expect(lines[0]).toContain('codemie proxy connect');
    expect(lines.some((l) => /Analytics project: /.test(l))).toBe(false);
    expect(mocks.analyticsProjectOf).not.toHaveBeenCalled();
  });

  it('names a running daemon started by an older CLI (it does not know a stored "no")', async () => {
    mocks.readDaemonStatus.mockResolvedValue({ running: true, state: { version: '0.1.0' } });
    mocks.isOlderDaemon.mockResolvedValue(true);
    const findings = await analyticsProjectFindings();
    const older = findings.find((f) => /older CLI/.test(f.message));
    expect(older).toMatchObject({ level: 'warn', fix: { command: 'codemie proxy restart' } });
    expect(older?.message).toMatch(/stored consent "no"/);
  });
});
