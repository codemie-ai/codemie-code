import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveGitEmail: vi.fn(async () => 'git@example.com'),
  resolveCodemieCliEmail: vi.fn(async () => 'cli@example.com'),
  resolveOsUser: vi.fn(() => 'osuser'),
  resolveIdentity: vi.fn(async () => ({ developerName: 'Dev User', identitySource: 'jwt' })),
  resolveEmailFromCredentials: vi.fn(() => 'dev@example.com'),
}));
const project = vi.hoisted(() => ({
  coldStartTarget: vi.fn(async (): Promise<unknown> => undefined),
  analyticsProjectOf: vi.fn(async (_name: string | undefined): Promise<string | undefined> => undefined),
  readPinnedProjectName: vi.fn(async (_id: string): Promise<unknown> => undefined),
  pinProjectName: vi.fn(async (_id: string, p: string, origin?: 'proxy') => (origin ? { project: p, origin } : { project: p })),
  load: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
  readStoredDestination: vi.fn(async (): Promise<unknown> => ({ kind: 'none' })),
  readBackgroundChoice: vi.fn(async (): Promise<unknown> => ({ kind: 'none' })),
}));

vi.mock('@/agents/core/identity-resolver.js', () => mocks);
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: vi.fn(async () => null) }));
vi.mock('@/utils/cli-updater.js', () => ({ getCurrentCliVersion: vi.fn(async () => '1.2.3') }));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    getActiveProfileName: vi.fn(async () => null),
    load: project.load,
    hasLocalConfig: vi.fn(async () => false),
    analyticsProjectOf: project.analyticsProjectOf,
  },
}));
vi.mock('@/agents/core/session-project-pin.js', () => ({
  readPinnedProjectName: project.readPinnedProjectName,
  pinProjectName: project.pinProjectName,
}));
vi.mock('@/cli/commands/proxy/cold-start-target.js', () => ({ coldStartTarget: project.coldStartTarget }));
vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({
  readStoredDestination: project.readStoredDestination,
  readBackgroundChoice: project.readBackgroundChoice,
}));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn() } }));

const {
  resolveIdentityFields,
  resolveIdentityCandidateFields,
  resolveAnalyticsProject,
  resolveLaunchAnalyticsProject,
} = await import('../identity-fields.js');

describe('identity-fields', () => {
  const originalProject = process.env.CODEMIE_PROJECT;

  beforeEach(() => {
    process.env.CODEMIE_PROJECT = 'my-project';
  });

  afterEach(() => {
    if (originalProject === undefined) {
      delete process.env.CODEMIE_PROJECT;
    } else {
      process.env.CODEMIE_PROJECT = originalProject;
    }
  });

  it('merges the ranked identity with CODEMIE_PROJECT and the CLI version', async () => {
    await expect(resolveIdentityFields({ cwd: '/repo', sessionId: 's' })).resolves.toEqual({
      user_email: 'dev@example.com',
      developer_name: 'Dev User',
      identity_source: 'jwt',
      codemie_project_name: 'my-project',
      codemie_cli_version: '1.2.3',
    });
  });

  it('returns each raw identity candidate independently', async () => {
    await expect(resolveIdentityCandidateFields({ cwd: '/repo' })).resolves.toEqual({
      git_email: 'git@example.com',
      codemie_cli_email: 'cli@example.com',
      os_user: 'osuser',
    });
  });

  it('never throws: an identity-tier failure degrades the identity fields only', async () => {
    mocks.resolveIdentity.mockRejectedValueOnce(new Error('boom'));

    const fields = await resolveIdentityFields({ cwd: '/repo', sessionId: 's' });

    expect(fields).toEqual({
      user_email: '',
      developer_name: '',
      identity_source: '',
      codemie_project_name: 'my-project',
      codemie_cli_version: '1.2.3',
    });
  });

  describe('resolveAnalyticsProject', () => {
    beforeEach(() => {
      project.coldStartTarget.mockReset().mockResolvedValue(undefined);
      project.analyticsProjectOf.mockReset().mockResolvedValue(undefined);
      project.readPinnedProjectName.mockReset().mockResolvedValue(undefined);
      project.pinProjectName.mockClear();
      project.load.mockReset().mockResolvedValue({ codeMieProject: 'epm-cdme' });
      project.readStoredDestination.mockReset().mockResolvedValue({ kind: 'none' });
      project.readBackgroundChoice.mockReset().mockResolvedValue({ kind: 'none' });
    });

    it("the stored destination's project wins over the proxy profile's, is pinned as proxy, and reads no profile (AC1)", async () => {
      project.readStoredDestination.mockResolvedValue({
        kind: 'stored',
        value: { project: 'Stored-P', environmentUrl: 'https://e.example.com/api', owner: 'dev@example.com', loginUrl: 'https://e.example.com', savedAt: 1 },
      });
      project.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'codemie-sso', state: {} });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'Stored-P', origin: 'proxy' });
      expect(project.pinProjectName).toHaveBeenCalledWith('s1', 'Stored-P', 'proxy', expect.stringMatching(/^dest-/));
      expect(project.coldStartTarget).not.toHaveBeenCalled();
      expect(project.analyticsProjectOf).not.toHaveBeenCalled();
    });

    it("an ingest record's project is the project, origin proxy, pinned under the ingest binding, no profile read", async () => {
      project.readBackgroundChoice.mockResolvedValue({
        kind: 'ingest',
        value: { ingestUrl: 'https://ingest.example.com/api', project: 'Sandbox-P', receiverAssignsOwner: true, savedAt: 1 },
      });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', 's-ingest')).toEqual({ project: 'Sandbox-P', origin: 'proxy' });
      expect(project.pinProjectName).toHaveBeenCalledWith('s-ingest', 'Sandbox-P', 'proxy', expect.stringMatching(/^dest-/));
      expect(project.coldStartTarget).not.toHaveBeenCalled();
      expect(project.analyticsProjectOf).not.toHaveBeenCalled();
    });

    it('an unreadable stored destination is a failed lookup: the fallback is not pinned and no profile is read', async () => {
      project.readStoredDestination.mockResolvedValue({ kind: 'unreadable' });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'my-project', unresolved: true });
      expect(project.pinProjectName).not.toHaveBeenCalled();
      expect(project.coldStartTarget).not.toHaveBeenCalled();
    });

    it('a session pin wins first, with its origin', async () => {
      project.readPinnedProjectName.mockResolvedValue({ project: 'pinned-p', origin: 'proxy' });
      project.analyticsProjectOf.mockResolvedValue('other');
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'pinned-p', origin: 'proxy' });
      expect(project.coldStartTarget).not.toHaveBeenCalled();
      expect(project.pinProjectName).not.toHaveBeenCalled();
    });

    it("with no pin, the proxy profile's analytics project wins over CODEMIE_PROJECT and the repo config, and is pinned as proxy", async () => {
      project.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'codemie-sso', state: {} });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'P', origin: 'proxy' });
      expect(project.analyticsProjectOf).toHaveBeenCalledWith('codemie-sso');
      expect(project.pinProjectName).toHaveBeenCalledWith('s1', 'P', 'proxy', undefined);
    });

    it("AC2 home (connection record, no stored destination): the recorded profile's project, origin proxy", async () => {
      project.readStoredDestination.mockResolvedValue({ kind: 'none' });
      project.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'work' });
      project.analyticsProjectOf.mockImplementation(async (name) => (name === 'work' ? 'Recorded-P' : undefined));
      expect(await resolveAnalyticsProject('/repo', 's-ac2')).toEqual({ project: 'Recorded-P', origin: 'proxy' });
      expect(project.coldStartTarget).toHaveBeenCalledWith();
      expect(project.pinProjectName).toHaveBeenCalledWith('s-ac2', 'Recorded-P', 'proxy', undefined);
    });

    it('with no proxy analytics project, the env → cwd chain applies and is pinned with no origin', async () => {
      project.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'repo-only' });
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'my-project' });
      expect(project.pinProjectName).toHaveBeenCalledWith('s1', 'my-project');
      delete process.env.CODEMIE_PROJECT;
      expect(await resolveAnalyticsProject('/repo', 's2')).toEqual({ project: 'epm-cdme' });
    });

    it('with no target profile, the env → cwd chain applies', async () => {
      delete process.env.CODEMIE_PROJECT;
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'epm-cdme' });
      expect(project.analyticsProjectOf).toHaveBeenCalledWith(undefined);
    });

    it('a failing proxy lookup falls back, marked unresolved, and never throws', async () => {
      project.coldStartTarget.mockRejectedValue(new Error('boom'));
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'my-project', unresolved: true });
    });

    it('a failing proxy lookup does not pin the fallback, so a later hook retries and gets the proxy project', async () => {
      project.coldStartTarget.mockRejectedValueOnce(new Error('EACCES'));
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'my-project', unresolved: true });
      expect(project.pinProjectName).not.toHaveBeenCalled();

      project.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'codemie-sso', state: {} });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'P', origin: 'proxy' });
      expect(project.pinProjectName).toHaveBeenCalledWith('s1', 'P', 'proxy', undefined);
    });

    it('a failing analytics-project read is a failure too, not an absent project', async () => {
      project.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'work' });
      project.analyticsProjectOf.mockRejectedValue(new Error('read failed'));
      expect(await resolveAnalyticsProject('/repo', 's1')).toEqual({ project: 'my-project', unresolved: true });
      expect(project.pinProjectName).not.toHaveBeenCalled();
    });

    it('the target selection does not depend on the folder being resolved (no working-directory fallback)', async () => {
      await resolveAnalyticsProject('/other/folder', undefined);
      expect(project.coldStartTarget).toHaveBeenCalledWith();
    });

    it('without a session id nothing is read from or written to the pin', async () => {
      project.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'g' });
      project.analyticsProjectOf.mockResolvedValue('P');
      expect(await resolveAnalyticsProject('/repo', undefined)).toEqual({ project: 'P', origin: 'proxy' });
      expect(project.readPinnedProjectName).not.toHaveBeenCalled();
      expect(project.pinProjectName).not.toHaveBeenCalled();
    });

    describe('resolveLaunchAnalyticsProject (the legacy /v1/metrics project of a gated launch)', () => {
      it("the proxy profile's analytics project wins over the launcher's project and is pinned as proxy", async () => {
        project.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'codemie-sso', state: {} });
        project.analyticsProjectOf.mockResolvedValue('P');
        expect(await resolveLaunchAnalyticsProject('native-1', 'Y')).toEqual({ project: 'P', origin: 'proxy' });
        expect(project.pinProjectName).toHaveBeenCalledWith('native-1', 'P', 'proxy', undefined);
      });

      it("the stamp's pin wins: the gate and the OTLP record name one project", async () => {
        project.readPinnedProjectName.mockResolvedValue({ project: 'P', origin: 'proxy' });
        expect(await resolveLaunchAnalyticsProject('native-1', 'Y')).toEqual({ project: 'P', origin: 'proxy' });
        expect(project.coldStartTarget).not.toHaveBeenCalled();
      });

      it("with no proxy analytics project, the launcher's project, pinned with no origin (as on main)", async () => {
        project.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'repo-only' });
        expect(await resolveLaunchAnalyticsProject('native-1', ' Y ')).toEqual({ project: 'Y' });
        expect(project.pinProjectName).toHaveBeenCalledWith('native-1', 'Y');
        expect(project.load).not.toHaveBeenCalled();
      });

      it("a failing lookup gives the launcher's project unpinned, marked unresolved", async () => {
        project.coldStartTarget.mockRejectedValue(new Error('boom'));
        expect(await resolveLaunchAnalyticsProject('native-1', 'Y')).toEqual({ project: 'Y', unresolved: true });
        expect(project.pinProjectName).not.toHaveBeenCalled();
      });
    });

    it('unstamped events carry the proxy analytics project', async () => {
      project.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'codemie-sso', state: {} });
      project.analyticsProjectOf.mockResolvedValue('P');
      const fields = await resolveIdentityFields({ cwd: '/repo', sessionId: 's1' });
      expect(fields.codemie_project_name).toBe('P');
    });
  });
});
