import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { evidenceDir } from '../evidence/record-store.js';
import { pendingOwnerDir } from '../evidence/owner-pending.js';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { format } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsSourceError } from '@/utils/errors.js';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

// The real daemon-manager resolves its state file at load and the real cold start writes Claude Code's settings:
// both land under a home of this file's own.
const backendPolicy = new BackendPolicy();
/** The backend's steps with the local mode's answer for a batch the intake did not take. */
class PassPolicy extends BackendPolicy {
  override onBatchNotTaken(): 'block' | 'pass' {
    return 'pass';
  }
}
const isolatedHome = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otlp-adapter-home-'));
  const saved = {
    HOME: process.env['HOME'],
    USERPROFILE: process.env['USERPROFILE'],
    CODEMIE_HOME: process.env['CODEMIE_HOME'],
  };
  process.env['HOME'] = dir;
  process.env['USERPROFILE'] = dir;
  process.env['CODEMIE_HOME'] = path.join(dir, '.codemie');
  fs.mkdirSync(process.env['CODEMIE_HOME'], { recursive: true });
  return { dir, saved };
});
afterAll(() => {
  for (const [key, value] of Object.entries(isolatedHome.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolatedHome.dir, { recursive: true, force: true });
});

const detectGitBranchMock = vi.fn();
const detectGitRemoteRepoMock = vi.fn();
const getRawGitOriginMock = vi.fn();
const resolveProjectOriginMock = vi.fn();

vi.mock('@/utils/processes.js', async () => ({
  ...(await vi.importActual<typeof import('@/utils/processes.js')>('@/utils/processes.js')),
  detectGitBranch: detectGitBranchMock,
  detectGitRemoteRepo: detectGitRemoteRepoMock,
  getRawGitOrigin: getRawGitOriginMock,
}));
const resolveHookCredentialsMock = vi.fn();
const resolveIdentityMock = vi.fn();
const getActiveProfileNameMock = vi.fn();
const configLoadMock = vi.fn();
const hasLocalConfigMock = vi.fn();
const getCurrentCliVersionMock = vi.fn();
const readPinnedProjectNameMock = vi.fn();
const pinProjectNameMock = vi.fn();
const loadLocalConfigProfileMock = vi.fn();
const loadGlobalConfigProfileMock = vi.fn();
const resolveSSOAuthMock = vi.fn();

vi.mock('../hook-credentials.js', () => ({ resolveHookCredentials: resolveHookCredentialsMock }));
vi.mock('../identity-resolver.js', async () => ({
  ...(await vi.importActual<typeof import('../identity-resolver.js')>('../identity-resolver.js')),
  resolveIdentity: resolveIdentityMock,
}));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    getActiveProfileName: getActiveProfileNameMock,
    load: configLoadMock,
    hasLocalConfig: hasLocalConfigMock,
    resolveProfileIdentity: vi.fn(async (...args: unknown[]) => ({ projectOrigin: await resolveProjectOriginMock(...args) })),
    isLocalProfile: vi.fn(async () => false),
    loadLocalConfigProfile: loadLocalConfigProfileMock,
    loadGlobalConfigProfile: loadGlobalConfigProfileMock,
    // No proxy analytics project: a missing method would read as a failed lookup, which is never pinned
    analyticsProjectOf: vi.fn(async () => undefined),
  },
}));
vi.mock('@/providers/plugins/sso/auth/index.js', async () => ({
  ...(await vi.importActual<typeof import('@/providers/plugins/sso/auth/index.js')>('@/providers/plugins/sso/auth/index.js')),
  resolveSSOAuth: resolveSSOAuthMock,
}));
vi.mock('@/utils/cli-updater.js', () => ({ getCurrentCliVersion: getCurrentCliVersionMock }));
vi.mock('../session-project-pin.js', () => ({
  readPinnedProjectName: readPinnedProjectNameMock,
  pinProjectName: pinProjectNameMock,
}));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), notice: vi.fn(), success: vi.fn(), status: vi.fn() },
}));
const readStateMock = vi.fn();
const checkStatusMock = vi.fn();
const spawnDaemonMock = vi.fn();
const readConnectionRecordMock = vi.fn();
const writeConnectionRecordMock = vi.fn();
const seedConnectionRecordMock = vi.fn();
const stopDaemonMock = vi.fn();
vi.mock('@/cli/commands/proxy/daemon-manager.js', async () => ({
  ...(await vi.importActual<typeof import('@/cli/commands/proxy/daemon-manager.js')>('@/cli/commands/proxy/daemon-manager.js')),
  readState: readStateMock,
  readConnectionRecord: readConnectionRecordMock,
  writeConnectionRecord: writeConnectionRecordMock,
  seedConnectionRecord: seedConnectionRecordMock,
  checkStatus: checkStatusMock,
  stopDaemon: stopDaemonMock,
  spawnDaemon: spawnDaemonMock,
}));

const { OtlpAgentAdapter } = await import('../OtlpAgentAdapter.js');
type Decision = import('../OtlpAgentAdapter.js').ForwardDecision;
type Context = import('../OtlpAgentAdapter.js').OtlpHookContext;

interface FakeInput {
  cwd: string;
  prompt?: string;
  sessionId?: string;
  payload: Record<string, unknown>[];
  block?: boolean;
  hook_event_name?: string;
}

class FakeAdapter extends OtlpAgentAdapter<FakeInput> {
  readonly name: string = 'fake';
  tracked = true;
  enforced = false;
  untrackedCalls: FakeInput[] = [];
  dropped: readonly string[] = [];

  protected parseHookInput(raw: string): FakeInput | null {
    const parsed = JSON.parse(raw) as Partial<FakeInput>;
    return typeof parsed.cwd === 'string' ? (parsed as FakeInput) : null;
  }
  protected extractHookContext(input: FakeInput): Context {
    return { cwd: input.cwd, prompt: input.prompt, sessionId: input.sessionId };
  }
  protected async isTracked(): Promise<boolean> {
    return this.tracked;
  }
  protected droppedFields(): readonly string[] {
    return this.dropped;
  }
  protected requiresSpoolAcceptance(): boolean {
    return this.enforced;
  }
  protected async onUntrackedHook(input: FakeInput): Promise<void> {
    this.untrackedCalls.push(input);
  }
  protected async evaluate(input: FakeInput): Promise<Decision> {
    if (input.block) {
      return { decision: 'block', reason: 'nope', hookSpecificOutput: { x: 1 } };
    }
    return { decision: 'forward', payload: input.payload };
  }
  protected async resolveAgentFields(input: FakeInput): Promise<Record<string, unknown>> {
    this.resolvedWith.push(input);
    return { platform: 'fake-platform' };
  }
  resolvedWith: FakeInput[] = [];
  protected resolveEventType(event: Record<string, unknown>): string {
    return event['kind'] === 'start' ? 'fake.start' : 'fake.event';
  }
  /** Test-only deterministic id: `<type>:<session>:<sha256(payload + timestamp)>`. */
  /** The `reduced` option each event id was asked for, so a test can check the adapter keys a reduced id. */
  readonly idOptions: Array<{ reduced: boolean } | undefined> = [];

  protected buildEventId(
    event: Record<string, unknown>,
    payload: Record<string, unknown>,
    timestamp: string,
    options?: { reduced: boolean }
  ): string {
    this.idOptions.push(options);
    const hash = createHash('sha256').update(`${JSON.stringify(payload)}::${timestamp}`).digest('hex');
    return `${String(event['type'])}:${String(event['session_id'])}:${hash}`;
  }
}

const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; // gitleaks:allow
const AWS = 'AKIAIOSFODNN7EXAMPLE'; // gitleaks:allow

/** A jwt-shaped access token carrying the given claims. */
const tokenWith = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

/** A stored cookie login as the SSO resolver hands it out. */
const cookieAuth = (cookies: Record<string, string>, apiUrl: string) =>
  toSSOAuth({ type: 'cookie', record: { cookies, apiUrl } }, apiUrl);

describe('OtlpAgentAdapter.processOtlpEvent', () => {
  const ensureOtlpProxy = vi.fn(async () => {});
  const forwardToSpool = vi.fn(async () => true);
  const deps = { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool: forwardToSpool };
  let adapter: FakeAdapter;

  const run = (input: Partial<FakeInput> = {}) =>
    adapter.processOtlpEvent(JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }], ...input }), deps);
  /** Every event from the batch call(s), in send order. */
  const forwarded = () =>
    forwardToSpool.mock.calls.flatMap(([events]) => events as Record<string, unknown>[]);

  beforeEach(() => {
    vi.clearAllMocks();
    forwardToSpool.mockResolvedValue(true);
    adapter = new FakeAdapter();
    detectGitBranchMock.mockResolvedValue('main');
    detectGitRemoteRepoMock.mockResolvedValue('org/repo');
    resolveHookCredentialsMock.mockResolvedValue(cookieAuth({ codemie_access_token: tokenWith({ email: 'dev@example.com' }) }, 'https://api'));
    resolveIdentityMock.mockResolvedValue({ developerName: 'dev@example.com', identitySource: 'jwt' });
    getActiveProfileNameMock.mockResolvedValue('work');
    configLoadMock.mockResolvedValue({ codeMieProject: 'proj-1' });
    getCurrentCliVersionMock.mockResolvedValue('1.2.3');
    readPinnedProjectNameMock.mockResolvedValue(undefined);
    pinProjectNameMock.mockImplementation(async (_sessionId: string, project: string, origin?: 'proxy') => (origin ? { project, origin } : { project }));
    getRawGitOriginMock.mockResolvedValue('https://user:secret@git.example.com/org/repo.git');
    resolveProjectOriginMock.mockResolvedValue('profile');
    hasLocalConfigMock.mockResolvedValue(false);
    delete process.env['SDLC_ANALYTICS_STORY_ID'];
    delete process.env['CODEMIE_PROJECT'];
    delete process.env['CODEMIE_SESSION_ID']; // native launch unless a test sets it (ambient shells are managed)
    delete process.env['CLAUDE_PROJECT_DIR'];
  });

  afterEach(() => {
    delete process.env['SDLC_ANALYTICS_STORY_ID'];
    delete process.env['CODEMIE_PROJECT'];
    delete process.env['CLAUDE_PROJECT_DIR'];
    vi.restoreAllMocks();
  });

  it('runs under the isolated home', () => {
    expect(homedir()).toBe(isolatedHome.dir);
  });

  it('gates on isTracked before ensureOtlpProxy and forwards nothing for untracked projects', async () => {
    adapter.tracked = false;
    await run();
    expect(ensureOtlpProxy).not.toHaveBeenCalled();
    expect(forwardToSpool).not.toHaveBeenCalled();
  });

  it('calls onUntrackedHook with the parsed input when a project is not tracked', async () => {
    adapter.tracked = false;
    await run({ cwd: '/untracked-repo' });
    expect(adapter.untrackedCalls).toHaveLength(1);
    expect(adapter.untrackedCalls[0]).toMatchObject({ cwd: '/untracked-repo' });
  });

  it('ignores a payload parseHookInput rejects', async () => {
    await adapter.processOtlpEvent(JSON.stringify({ nothing: true }), deps);
    expect(ensureOtlpProxy).not.toHaveBeenCalled();
    expect(forwardToSpool).not.toHaveBeenCalled();
  });

  it('still throws on malformed JSON', async () => {
    await expect(adapter.processOtlpEvent('not json', deps)).rejects.toThrow();
  });

  it.each([
    ['UserPromptSubmit', 'UserPromptSubmit'],
    ['PostToolUse', 'PostToolUse'],
    ['no hook_event_name', undefined],
  ])('ensures the proxy before forwarding, passing the event of a %s input', async (_name, event) => {
    await run(event === undefined ? {} : { hook_event_name: event });
    expect(ensureOtlpProxy).toHaveBeenCalledWith('fake', event);
    expect(ensureOtlpProxy.mock.invocationCallOrder[0]).toBeLessThan(forwardToSpool.mock.invocationCallOrder[0]);
  });

  describe('the hook event reaches the cold start over a live daemon of an older CLI', () => {
    const OLDER_LIVE = {
      pid: process.pid,
      port: 52401,
      url: 'http://127.0.0.1:52401',
      startedAt: new Date().toISOString(),
      profile: 'p-old',
      gatewayKey: 'k-old',
      targetUrl: 'https://old.example.com',
      provider: 'ai-run-sso',
      project: 'proj-old',
    };
    class ClaudeCodeAdapter extends FakeAdapter {
      override readonly name = 'claude-code-otlp';
    }
    const runReal = async (event: string) => {
      const { ensureOtlpProxy: realEnsureOtlpProxy } = await import('@/cli/commands/proxy/otlp-cold-start.js');
      await adapter.processOtlpEvent(
        JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }], hook_event_name: event }),
        { policy: backendPolicy, ensureOtlpProxy: realEnsureOtlpProxy, forwardOtlpEventsToSpool: forwardToSpool }
      );
    };

    beforeEach(() => {
      readStateMock.mockResolvedValue({ ...OLDER_LIVE });
      readConnectionRecordMock.mockResolvedValue(null);
      loadGlobalConfigProfileMock.mockResolvedValue({ name: 'default' });
      spawnDaemonMock.mockResolvedValue({ ...OLDER_LIVE, version: '9.9.9' });
    });

    it.each(['UserPromptSubmit', 'PostCompact'])('claude-code-otlp adopts it as it is on %s', async (event) => {
      const { logger } = await import('@/utils/logger.js');
      adapter = new ClaudeCodeAdapter();
      await runReal(event);
      expect(stopDaemonMock).not.toHaveBeenCalled();
      expect(spawnDaemonMock).not.toHaveBeenCalled();
      expect(seedConnectionRecordMock).toHaveBeenCalledWith(
        expect.objectContaining({ pid: process.pid, project: 'proj-old' })
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('ensureOtlpProxy failed'));
    });

    it('another agent replaces it on UserPromptSubmit', async () => {
      await runReal('UserPromptSubmit');
      expect(stopDaemonMock).toHaveBeenCalledTimes(1);
      expect(spawnDaemonMock.mock.calls[0][0]).toMatchObject({ project: 'proj-old', profile: 'p-old' });
    });

    it('replaces it from its own state on PostToolUse', async () => {
      await runReal('PostToolUse');
      expect(stopDaemonMock).toHaveBeenCalledTimes(1);
      expect(spawnDaemonMock).toHaveBeenCalledTimes(1);
      expect(spawnDaemonMock.mock.calls[0][0]).toMatchObject({ project: 'proj-old', profile: 'p-old', port: 52401 });
    });
  });

  it('swallows an ensureOtlpProxy failure, logs it, and still forwards the event', async () => {
    const { logger } = await import('@/utils/logger.js');
    ensureOtlpProxy.mockRejectedValueOnce(new Error('Daemon failed to start within 5 seconds'));
    await expect(run()).resolves.toBeUndefined();
    expect(forwardToSpool).toHaveBeenCalledTimes(1);
    expect(ensureOtlpProxy.mock.invocationCallOrder[0]).toBeLessThan(forwardToSpool.mock.invocationCallOrder[0]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[fake] ensureOtlpProxy failed (non-blocking): Daemon failed to start within 5 seconds')
    );
  });

  it('prints the decision and forwards nothing on the block path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await run({ block: true });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ decision: 'block', reason: 'nope', hookSpecificOutput: { x: 1 } }));
    expect(forwardToSpool).not.toHaveBeenCalled();
  });

  describe('stdout carries only the protocol answer', () => {
    /** Every stdout write, console.log included (routed the way Node's console writes it). */
    const captureStdout = () => {
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        process.stdout.write(`${format(...args)}\n`);
      });
      return write;
    };

    it('writes nothing to stdout on a non-blocking event', async () => {
      const write = captureStdout();
      await run();
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    });

    it('writes exactly one JSON line to stdout on a blocking event', async () => {
      const write = captureStdout();
      await run({ block: true });
      expect(write).toHaveBeenCalledTimes(1);
      const out = String(write.mock.calls[0][0]);
      expect(out.endsWith('\n')).toBe(true);
      expect(out.trimEnd().split('\n')).toHaveLength(1);
      expect(JSON.parse(out)).toEqual({ decision: 'block', reason: 'nope', hookSpecificOutput: { x: 1 } });
    });

    it('writes exactly one JSON line to stdout when the blocking event cold-starts the daemon', async () => {
      configLoadMock.mockResolvedValue({ name: 'p', baseUrl: 'https://x.example.com/api', codeMieProject: 'proj-1' });
      readConnectionRecordMock.mockResolvedValue({ version: 1, profile: 'p', clientType: 'fake', updatedAt: '' });
      loadLocalConfigProfileMock.mockResolvedValue({ name: 'p' });
      resolveSSOAuthMock.mockResolvedValue(cookieAuth({ s: 'x' }, 'https://api'));
      readStateMock.mockResolvedValue(null);
      checkStatusMock.mockResolvedValue({ running: false, state: null });
      spawnDaemonMock.mockResolvedValue({ pid: process.pid, port: 4001, url: 'http://127.0.0.1:4001', startedAt: new Date().toISOString() });
      const { ensureOtlpProxy: realEnsureOtlpProxy } = await import('@/cli/commands/proxy/otlp-cold-start.js');
      const write = captureStdout();

      await adapter.processOtlpEvent(
        JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }], block: true }),
        { policy: backendPolicy, ensureOtlpProxy: realEnsureOtlpProxy, forwardOtlpEventsToSpool: forwardToSpool }
      );

      expect(spawnDaemonMock).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      const out = String(write.mock.calls[0][0]);
      expect(out.trimEnd().split('\n')).toHaveLength(1);
      expect(JSON.parse(out)).toMatchObject({ decision: 'block' });
    });
  });

  it('merges the four common fields and agent fields into every record', async () => {
    await run({ payload: [{ a: 1 }, { a: 2 }] });
    expect(detectGitBranchMock).toHaveBeenCalledWith('/repo');
    expect(detectGitRemoteRepoMock).toHaveBeenCalledWith('/repo');
    expect(forwarded()).toHaveLength(2);
    expect(forwarded()[0]).toMatchObject({ a: 1, git_branch: 'main', repo_remote: 'org/repo', story_id: '', story_source: '', platform: 'fake-platform' });
    expect(forwarded()[1]).toMatchObject({ a: 2, git_branch: 'main', repo_remote: 'org/repo', story_id: '', story_source: '', platform: 'fake-platform' });
    expect(forwardToSpool.mock.calls.map(([, name]) => name)).toEqual(['fake']);
  });

  it("keeps a record's own non-empty value and does not let undefined / '' clobber the base value", async () => {
    await run({
      payload: [
        { git_branch: 'own-branch', repo_remote: 'own/remote' },
        { git_branch: '', repo_remote: undefined },
      ],
    });
    const [own, empty] = forwarded();
    expect(own).toMatchObject({ git_branch: 'own-branch', repo_remote: 'own/remote' });
    expect(empty).toMatchObject({ git_branch: 'main', repo_remote: 'org/repo' });
  });

  it('passes the parsed hook input to resolveAgentFields', async () => {
    await run({ cwd: '/input-repo' });
    expect(adapter.resolvedWith).toHaveLength(1);
    expect(adapter.resolvedWith[0]).toMatchObject({ cwd: '/input-repo' });
  });

  it('lets agent fields override everything else', async () => {
    await run({ payload: [{ platform: 'record-platform' }] });
    expect(forwarded()[0]['platform']).toBe('fake-platform');
  });

  it('reads the explicit story from the hook process env', async () => {
    process.env['SDLC_ANALYTICS_STORY_ID'] = 'ABC-1';
    await run();
    expect(forwarded()[0]).toMatchObject({ story_id: 'ABC-1', story_source: 'explicit' });
  });

  it('resolves marker story from the prompt, above the branch', async () => {
    detectGitBranchMock.mockResolvedValue('feature/BR-2');
    await run({ prompt: 'story: MK-3' });
    expect(forwarded()[0]).toMatchObject({ story_id: 'MK-3', story_source: 'marker' });
  });

  it('resolves no story for a UUID prompt on a ticket-less branch', async () => {
    detectGitBranchMock.mockResolvedValue('main');
    await run({ prompt: 'look at session 38a8bb8d-39d4-49b2-a43e-20c8e1f66c87' });
    expect(forwarded()[0]).toMatchObject({ story_id: '', story_source: '' });
  });

  it('resolves a real key from the prompt as a mention story', async () => {
    detectGitBranchMock.mockResolvedValue('main');
    await run({ prompt: 'check EPMCDME-15301 please' });
    expect(forwarded()[0]).toMatchObject({ story_id: 'EPMCDME-15301', story_source: 'mention' });
  });

  it('prefers the upper-case key over lower-case noise in the mention tier', async () => {
    detectGitBranchMock.mockResolvedValue('main');
    await run({ prompt: 'use node-20 for EPMCDME-15301' });
    expect(forwarded()[0]).toMatchObject({ story_id: 'EPMCDME-15301', story_source: 'mention' });
  });

  it('falls back to the branch story when there is no prompt', async () => {
    detectGitBranchMock.mockResolvedValue('feature/BR-2');
    await run();
    expect(forwarded()[0]).toMatchObject({ story_id: 'BR-2', story_source: 'branch' });
  });

  it("re-derives the branch story for an event's own git_branch when it differs from the hook-time branch", async () => {
    detectGitBranchMock.mockResolvedValue('feature/BR-2'); // hook-time branch: ticketed
    await run({ payload: [{ git_branch: 'master' }] }); // event's own branch: untracked
    expect(forwarded()[0]).toMatchObject({ git_branch: 'master', story_id: '', story_source: '' });
  });

  it("re-derives a branch story for an event's own git_branch even when the hook-time branch has none", async () => {
    detectGitBranchMock.mockResolvedValue('master'); // hook-time branch: untracked
    await run({ payload: [{ git_branch: 'feature/BR-2' }] }); // event's own branch: ticketed
    expect(forwarded()[0]).toMatchObject({ git_branch: 'feature/BR-2', story_id: 'BR-2', story_source: 'branch' });
  });

  it('never overrides an explicit or marker story even when the event carries a different, ticketed git_branch', async () => {
    process.env['SDLC_ANALYTICS_STORY_ID'] = 'ABC-1';
    detectGitBranchMock.mockResolvedValue('master');
    await run({ payload: [{ git_branch: 'feature/BR-2' }] });
    expect(forwarded()[0]).toMatchObject({ git_branch: 'feature/BR-2', story_id: 'ABC-1', story_source: 'explicit' });
  });

  it("stamps '' on a detached HEAD, even when the record carries an empty value", async () => {
    detectGitBranchMock.mockResolvedValue(undefined);
    await run({ payload: [{ git_branch: '' }] });
    expect(forwarded()[0]['git_branch']).toBe('');
  });

  describe('context fields', () => {
    it('stamps identity, project and version on every event, resolved for the hook cwd', async () => {
      await run({ payload: [{ a: 1 }, { a: 2 }] });
      expect(getActiveProfileNameMock).toHaveBeenCalledWith('/repo');
      expect(configLoadMock).toHaveBeenCalledWith('/repo', { name: 'work' });
      expect(resolveIdentityMock).toHaveBeenCalledWith(expect.objectContaining({ apiUrl: 'https://api' }), '/repo');
      for (const record of forwarded()) {
        expect(record).toMatchObject({
          user_email: 'dev@example.com',
          developer_name: 'dev@example.com',
          identity_source: 'jwt',
          codemie_project_name: 'proj-1',
          codemie_cli_version: '1.2.3',
        });
      }
    });

    it('resolves the context once per invocation, not per event', async () => {
      await run({ payload: [{ a: 1 }, { a: 2 }, { a: 3 }] });
      expect(resolveHookCredentialsMock).toHaveBeenCalledTimes(1);
      expect(configLoadMock).toHaveBeenCalledTimes(1);
    });

    it('without credentials leaves the email empty and takes the identity from a lower tier', async () => {
      resolveHookCredentialsMock.mockResolvedValue(null);
      resolveIdentityMock.mockResolvedValue({ developerName: 'git-user@example.com', identitySource: 'git' });
      await run();
      expect(resolveIdentityMock).toHaveBeenCalledWith(null, '/repo');
      expect(forwarded()[0]).toMatchObject({ user_email: '', developer_name: 'git-user@example.com', identity_source: 'git' });
    });

    it('omits the profile selector when there is no active profile', async () => {
      getActiveProfileNameMock.mockResolvedValue(null);
      await run();
      expect(configLoadMock).toHaveBeenCalledWith('/repo', undefined);
    });

    it('prefers CODEMIE_PROJECT over the resolved config, without even loading it', async () => {
      process.env['CODEMIE_PROJECT'] = 'env-project';
      await run();
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'env-project' });
      expect(configLoadMock).not.toHaveBeenCalled();
    });

    it('an adapter that opts into configured-wins keeps the configured project over a native shell CODEMIE_PROJECT', async () => {
      class ClaudeLike extends FakeAdapter {
        protected override readonly configuredProjectWins = true;
      }
      adapter = new ClaudeLike();
      process.env['CODEMIE_PROJECT'] = 'env-project';
      await run();
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'proj-1' });
    });

    it('configured-wins does not change a managed session: its exported project still wins', async () => {
      class ClaudeLike extends FakeAdapter {
        protected override readonly configuredProjectWins = true;
      }
      adapter = new ClaudeLike();
      process.env['CODEMIE_SESSION_ID'] = 'managed-1';
      process.env['CODEMIE_PROJECT'] = 'env-project';
      await run();
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'env-project' });
    });

    it('ignores a blank CODEMIE_PROJECT and falls back to the resolved config', async () => {
      process.env['CODEMIE_PROJECT'] = '   ';
      await run();
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'proj-1' });
    });

    it('ignores a blank CLAUDE_PROJECT_DIR and resolves from the hook cwd instead', async () => {
      process.env['CLAUDE_PROJECT_DIR'] = '   ';
      await run();
      expect(getActiveProfileNameMock).toHaveBeenCalledWith('/repo');
      // The reduction decision looks up the hook cwd's project (walking to the filesystem root outside git);
      // the blank pin is never used as a start.
      expect(hasLocalConfigMock.mock.calls.map(([dir]) => dir)).toEqual(['/repo', '/']);
    });

    it('resolves the config from CLAUDE_PROJECT_DIR, not the hook cwd, when it is set', async () => {
      process.env['CLAUDE_PROJECT_DIR'] = '/workspace/project';
      hasLocalConfigMock.mockResolvedValue(true);
      await run({ cwd: '/workspace/project/src' });
      expect(getActiveProfileNameMock).toHaveBeenCalledWith('/workspace/project');
      expect(configLoadMock).toHaveBeenCalledWith('/workspace/project', { name: 'work' });
    });

    it('walks up from CLAUDE_PROJECT_DIR to the nearest ancestor with a local .codemie config', async () => {
      const mono = mkdtempSync(join(tmpdir(), 'mono-'));
      mkdirSync(join(mono, '.git'));
      mkdirSync(join(mono, 'apps', 'web'), { recursive: true });
      process.env['CLAUDE_PROJECT_DIR'] = join(mono, 'apps', 'web');
      hasLocalConfigMock.mockImplementation(async (dir: string) => dir === mono);
      try {
        await run();
        expect(getActiveProfileNameMock).toHaveBeenCalledWith(mono);
      } finally {
        rmSync(mono, { recursive: true, force: true });
      }
    });

    it('falls back to CLAUDE_PROJECT_DIR itself when no ancestor has a local .codemie config', async () => {
      process.env['CLAUDE_PROJECT_DIR'] = '/workspace/project';
      hasLocalConfigMock.mockResolvedValue(false);
      await run();
      expect(getActiveProfileNameMock).toHaveBeenCalledWith('/workspace/project');
    });

    it('returns the pinned project for a session without re-resolving from cwd', async () => {
      readPinnedProjectNameMock.mockResolvedValue({ project: 'pinned-project' });
      await run({ sessionId: 's1' });
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'pinned-project' });
      expect(getActiveProfileNameMock).not.toHaveBeenCalled();
    });

    it("pins a session's first resolved project for its later hooks to read back unchanged", async () => {
      await run({ sessionId: 's1' });
      expect(pinProjectNameMock).toHaveBeenCalledWith('s1', 'proj-1');
    });

    it('a pinned project wins over CODEMIE_PROJECT, so a resumed session keeps its project', async () => {
      process.env['CODEMIE_PROJECT'] = 'env-project';
      readPinnedProjectNameMock.mockResolvedValue({ project: 'pinned-project' });
      await run({ sessionId: 's1' });
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'pinned-project' });
      expect(pinProjectNameMock).not.toHaveBeenCalled();
    });

    it('with no pin and no proxy analytics project, CODEMIE_PROJECT wins and is pinned with no origin', async () => {
      process.env['CODEMIE_PROJECT'] = 'env-project';
      await run({ sessionId: 's1' });
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'env-project' });
      expect(pinProjectNameMock).toHaveBeenCalledWith('s1', 'env-project');
    });

    it('does not consult or write the pin for a hook with no sessionId', async () => {
      await run();
      expect(readPinnedProjectNameMock).not.toHaveBeenCalled();
      expect(pinProjectNameMock).not.toHaveBeenCalled();
    });

    it("uses this hook's own resolved value when it loses the pin race", async () => {
      pinProjectNameMock.mockResolvedValue({ project: 'winner-project' });
      await run({ sessionId: 's1' });
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: 'winner-project' });
    });

    it('still forwards with empty identity fields when identity resolution fails, independent of project and version', async () => {
      resolveHookCredentialsMock.mockRejectedValue(new Error('boom'));
      await run();
      expect(forwarded()).toHaveLength(1);
      expect(forwarded()[0]).toMatchObject({
        user_email: '',
        developer_name: '',
        identity_source: '',
        codemie_project_name: 'proj-1',
        codemie_cli_version: '1.2.3',
        git_branch: 'main',
      });
    });

    it('uses an empty project name when the config cannot be loaded and an empty version when unknown', async () => {
      configLoadMock.mockRejectedValue(new Error('bad config'));
      getCurrentCliVersionMock.mockResolvedValue(null);
      await run();
      expect(forwarded()[0]).toMatchObject({ codemie_project_name: '', codemie_cli_version: '', developer_name: 'dev@example.com' });
    });
  });

  describe('built event', () => {
    it('stamps schema_version, a deterministic event_id, session_id and the repository identifier as cwd', async () => {
      await run({ payload: [{ session_id: 's1', n: 1 }, { session_id: 's1', n: 2 }] });
      const [first, second] = forwarded();
      expect(first).toMatchObject({ schema_version: 2, session_id: 's1', cwd: 'repo' });
      // `<type>:<session_id>:<sha256 of the record's canonical payload + timestamp>`.
      expect(String(first['event_id'])).toMatch(/^fake\.event:s1:[0-9a-f]{64}$/);
      expect(first['event_id']).not.toBe(second['event_id']);
    });

    it('re-derives the same event_id for identical content at the same timestamp', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-06T07:08:09.000Z'));
      try {
        await run({ payload: [{ session_id: 's1', n: 1 }] });
        await run({ payload: [{ session_id: 's1', n: 1 }] });
      } finally {
        vi.useRealTimers();
      }
      expect(forwarded()[1]['event_id']).toBe(forwarded()[0]['event_id']);
    });

    it('changes the id when the hook time changes', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-05-06T07:08:09.000Z'));
        await run({ payload: [{ session_id: 's1', n: 1 }] });
        vi.setSystemTime(new Date('2026-05-06T07:09:09.000Z'));
        await run({ payload: [{ session_id: 's1', n: 1 }] });
      } finally {
        vi.useRealTimers();
      }
      expect(forwarded()[1]['event_id']).not.toBe(forwarded()[0]['event_id']);
    });

    describe('cwd is the repository identifier, never an absolute path', () => {
      it.each([
        ['/Users/lika/Projects/qa-projects/pr609-preview-agents', 'qa-projects/pr609-preview-agents'],
        ['C:\\Projects\\qa-projects\\pr609-preview-agents', 'qa-projects/pr609-preview-agents'],
        [
          '/Users/alice/Library/Application Support/Claude-3p/local-agent-mode-sessions/abc/def/local_7fb4c6a0-a7b9-4121-960c-035d0e4830ff/outputs',
          'Cowork',
        ],
        ['/', 'unknown'],
      ])('stamps %s as %s on the event', async (cwd, expected) => {
        await run({ cwd });
        const event = forwarded()[0];
        expect(event['cwd']).toBe(expected);
        expect(event).not.toHaveProperty('raw');
        expect(String(event['cwd'])).not.toMatch(/^([/\\]|[A-Za-z]:)/);
      });

      it('keeps repo_remote empty when the remote is unknown', async () => {
        detectGitRemoteRepoMock.mockResolvedValue(undefined);
        await run({ cwd: '/Users/lika/Projects/qa-projects/pr609-preview-agents' });
        expect(forwarded()[0]).toMatchObject({ repo_remote: '', cwd: 'qa-projects/pr609-preview-agents' });
      });

      it('leaves a detected repo_remote unchanged', async () => {
        await run({ cwd: '/Users/lika/Projects/qa-projects/pr609-preview-agents' });
        expect(forwarded()[0]).toMatchObject({ repo_remote: 'org/repo', cwd: 'qa-projects/pr609-preview-agents' });
      });

      it('lets an event-supplied repo_remote override while cwd stays short', async () => {
        await run({ cwd: '/Users/lika/Projects/qa-projects/pr609-preview-agents', payload: [{ repo_remote: 'evt/remote' }] });
        expect(forwarded()[0]).toMatchObject({ repo_remote: 'evt/remote', cwd: 'qa-projects/pr609-preview-agents' });
      });
    });

    it('coerces a missing session_id to an empty string', async () => {
      await run({ payload: [{ a: 1 }] });
      expect(forwarded()[0]['session_id']).toBe('');
    });

    it('puts the hook cwd on derived events too, not the event\'s own', async () => {
      await run({ payload: [{ type: 'derived.event', session_id: 's1' }] });
      expect(forwarded()[0]['cwd']).toBe('repo');
    });

    it('resolves the type from resolveEventType and keeps an explicit one', async () => {
      await run({ payload: [{ kind: 'start' }, { kind: 'start', type: 'explicit.type' }, { type: '' }] });
      expect(forwarded().map((r) => r['type'])).toEqual(['fake.start', 'explicit.type', 'fake.event']);
    });

    it('truncates prompt and tool fields and derives prompt_body, masking a secret that straddles the cut first', async () => {
      await run({
        payload: [{
          prompt: 'p'.repeat(500),
          tool_input: { text: 'x'.repeat(500) },
          tool_response: `${'r'.repeat(280)} ${GH} ${'r'.repeat(300)}`,
          error: `${'e'.repeat(285)} ${AWS} ${'e'.repeat(300)}`,
        }],
      });
      const record = forwarded()[0];
      expect(record['prompt']).toHaveLength(200);
      expect(record['prompt_body']).toBe('p'.repeat(200));
      expect(record['tool_input']).toHaveLength(300);
      expect(String(record['tool_input']).startsWith('{"text":"x')).toBe(true);
      expect(record['tool_response']).toHaveLength(300);
      expect(record['error']).toHaveLength(300);
      expect(String(record['tool_response'])).toContain('[REDACTED]');
      expect(String(record['error'])).toContain('[REDACTED]');
      expect(JSON.stringify(record)).not.toContain('ghp_');
      expect(JSON.stringify(record)).not.toContain('AKIA');
    });

    it('does not leave a lone high surrogate when the cut falls inside an emoji', async () => {
      await run({
        payload: [{
          prompt: `${'p'.repeat(199)}😀tail`,
          tool_input: `${'t'.repeat(299)}😀tail`,
        }],
      });
      const record = forwarded()[0];
      expect(record['prompt']).toBe('p'.repeat(199));
      expect(record['prompt_body']).toBe('p'.repeat(199));
      expect(record['tool_input']).toBe('t'.repeat(299));
    });

    it('keeps a whole emoji that ends exactly at the cut', async () => {
      await run({ payload: [{ prompt: `${'p'.repeat(198)}😀tail` }] });
      expect(forwarded()[0]['prompt']).toBe(`${'p'.repeat(198)}😀`);
    });

    it('normalizes effort objects to their level and omits malformed values', async () => {
      await run({
        payload: [
          { effort: { level: 'high' } },
          { effort: { unsupported: true } },
        ],
      });

      const [valid, malformed] = forwarded();
      expect(valid['effort']).toBe('high');
      expect(valid).not.toHaveProperty('raw');
      expect(malformed).not.toHaveProperty('effort');
      expect(malformed).not.toHaveProperty('raw');
    });

    it('does not add truncated fields to events that lack them, and prompt_body is empty', async () => {
      await run({ payload: [{ a: 1 }] });
      const record = forwarded()[0];
      expect(record).not.toHaveProperty('prompt');
      expect(record).not.toHaveProperty('tool_input');
      expect(record['prompt_body']).toBe('');
    });

    it('drops an incoming raw field so it cannot bypass the limits, and any field a subclass lists', async () => {
      await run({ payload: [{ raw: { huge: 'x'.repeat(1000) }, message: 'm', a: 1 }] });
      expect(forwarded()[0]).not.toHaveProperty('raw');
      expect(JSON.stringify(forwarded()[0])).not.toContain('huge');
      // nothing else is dropped by default
      expect(forwarded()[0]['message']).toBe('m');

      forwardToSpool.mockClear();
      adapter.dropped = ['last_assistant_message', 'message'];
      await run({ payload: [{ last_assistant_message: 'long', message: 'm', kept: 'k' }] });
      const record = forwarded()[0];
      expect(record).not.toHaveProperty('last_assistant_message');
      expect(record).not.toHaveProperty('message');
      expect(record['kept']).toBe('k');
    });

    it('emits the enriched fields at the top level and never a raw mirror, with every free-text field masked', async () => {
      await run({
        payload: [
          {
            session_id: 's1',
            prompt: `hi ${GH}`,
            tool_input: { command: `export GITHUB_TOKEN=${GH}`, password: 'plainvalue', user: 'bob' },
            tool_response: `found ${AWS} in output`,
            error: 'failed: PASSWORD=hunter2xyz', // gitleaks:allow
            description: `uses ${GH}`,
            future_field: `value ${AWS}`,
          },
          { tool_response: { agentId: 'a1b2c3d4', status: 'completed' } },
        ],
      });
      const [record, agentRecord] = forwarded();
      expect(record).not.toHaveProperty('raw');
      expect(record).toMatchObject({
        event_id: record['event_id'],
        user_email: 'dev@example.com',
        codemie_project_name: 'proj-1',
        platform: 'fake-platform',
        schema_version: 2,
        prompt: 'hi [REDACTED]',
        prompt_body: 'hi [REDACTED]',
      });
      const serialised = JSON.stringify(record);
      for (const secret of [GH, AWS, 'hunter2xyz', 'plainvalue']) {
        expect(serialised).not.toContain(secret);
      }
      for (const field of ['tool_input', 'tool_response', 'error', 'description', 'future_field']) {
        expect(String(record[field])).toContain('[REDACTED]');
      }
      expect(String(record['tool_input'])).toContain('bob');
      // an "agentId" inside a tool_response is not a secret
      expect(String(agentRecord['tool_response'])).toContain('"agentId":"a1b2c3d4"');
    });

    it('leaves a secret-free event and the skip-list identifier fields exactly as they were, apart from raw', async () => {
      const toolInput = { command: 'ls -la', n: 3 };
      const identifiers = {
        file_path: `/work/${GH}.txt`, skill_name: 'my-skill', subagent_type: 'Explore',
        fork_agent_id: 'fork-1', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'toolu_01',
        agent_id: 'a1b2c3', agent_type: 'general', agent_name: 'worker', notification_type: 'idle', error_type: 'rate_limit',
      };
      await run({
        payload: [{
          session_id: 's1', prompt: 'list files', tool_input: toolInput, tool_response: 'ok',
          error: 'none', description: 'd', extra: 'plain', ...identifiers,
        }],
      });
      expect(forwarded()[0]).toMatchObject({
        ...identifiers,
        prompt: 'list files',
        prompt_body: 'list files',
        tool_input: JSON.stringify(toolInput),
        tool_response: 'ok',
        error: 'none',
        description: 'd',
        extra: 'plain',
      });
    });

    it('keeps a valid event timestamp, normalised to ISO', async () => {
      await run({ payload: [{ timestamp: '2026-01-02T03:04:05+02:00' }] });
      expect(forwarded()[0]['timestamp']).toBe('2026-01-02T01:04:05.000Z');
    });

    it('falls back to one hook time shared by all events for a missing or invalid timestamp', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-06T07:08:09.000Z'));
      try {
        await run({ payload: [{ a: 1 }, { timestamp: 'not a date' }, { timestamp: '' }] });
      } finally {
        vi.useRealTimers();
      }
      expect(forwarded().map((r) => r['timestamp'])).toEqual(Array(3).fill('2026-05-06T07:08:09.000Z'));
    });

    it('serialises to identical bytes on a re-send, so the timestamp never changes between retries', async () => {
      await run({ payload: [{ a: 1 }] });
      const bytes = JSON.stringify(forwarded()[0]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(JSON.stringify(forwarded()[0])).toBe(bytes);
    });
  });

  describe('spool forwarding', () => {
    it('sends every event as one batch, in payload order', async () => {
      await run({ payload: [{ n: 1 }, { n: 2 }, { n: 3 }] });
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
      expect(forwarded().map((r) => r['n'])).toEqual([1, 2, 3]);
    });

    it('does not resolve before the spool write has finished', async () => {
      let done = false;
      forwardToSpool.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        done = true;
        return true;
      });
      await run();
      expect(done).toBe(true);
    });

    it('does not retry a failed send when retryOnce is unset', async () => {
      forwardToSpool.mockResolvedValue(false);
      await run();
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
    });

    it('resends the same built events once more when retryOnce is set and the first send failed', async () => {
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        retryOnce: true,
      });
      forwardToSpool.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await run();
      expect(forwardToSpool).toHaveBeenCalledTimes(2);
      const [firstEvents] = forwardToSpool.mock.calls[0] as [Record<string, unknown>[]];
      const [secondEvents] = forwardToSpool.mock.calls[1] as [Record<string, unknown>[]];
      expect(secondEvents[0]['event_id']).toBe(firstEvents[0]['event_id']);
    });

    it('does not retry a second time when the retry also fails', async () => {
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        retryOnce: true,
      });
      forwardToSpool.mockResolvedValue(false);
      await run();
      expect(forwardToSpool).toHaveBeenCalledTimes(2);
    });

    it('calls finalize(true) after an accepted send and finalize(false) after a failed one with no retryOnce', async () => {
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        finalize,
      });
      forwardToSpool.mockResolvedValueOnce(true);
      await run();
      expect(finalize).toHaveBeenCalledWith(true);

      finalize.mockClear();
      forwardToSpool.mockResolvedValueOnce(false);
      await run();
      expect(finalize).toHaveBeenCalledWith(false);
    });

    it('calls finalize(true) for an empty payload without resolving context or sending', async () => {
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [],
        finalize,
      });
      await run();
      expect(forwardToSpool).not.toHaveBeenCalled();
      expect(detectGitBranchMock).not.toHaveBeenCalled();
      expect(finalize).toHaveBeenCalledWith(true);
    });
  });

  describe('skipped cold start (no recorded proxy connection, working directory profile has no baseUrl)', () => {
    it('writes nothing to stdout, finalizes false on a failed send, and re-sends the same batch with finalize(true) next time', async () => {
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        process.stdout.write(`${format(...args)}\n`);
      });
      readConnectionRecordMock.mockResolvedValue(null);
      readStateMock.mockResolvedValue(null);
      const { ensureOtlpProxy: realEnsureOtlpProxy } = await import('@/cli/commands/proxy/otlp-cold-start.js');
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        finalize,
      });
      // No proxy came up, so the spool refuses the batch; a later hook finds it accepted.
      forwardToSpool.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const realDeps = { policy: backendPolicy, ensureOtlpProxy: realEnsureOtlpProxy, forwardOtlpEventsToSpool: forwardToSpool };
      const input = JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }] });

      await adapter.processOtlpEvent(input, realDeps);

      expect(spawnDaemonMock).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(finalize).toHaveBeenLastCalledWith(false);

      await adapter.processOtlpEvent(input, realDeps);

      expect(forwardToSpool).toHaveBeenCalledTimes(2);
      const [firstEvents] = forwardToSpool.mock.calls[0] as [Record<string, unknown>[]];
      const [secondEvents] = forwardToSpool.mock.calls[1] as [Record<string, unknown>[]];
      expect(secondEvents.map((event) => event['a'])).toEqual(firstEvents.map((event) => event['a']));
      expect(finalize).toHaveBeenCalledTimes(2);
      expect(finalize).toHaveBeenLastCalledWith(true);
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('fail-closed enforcement (requiresSpoolAcceptance)', () => {
    it('does not throw when the spool rejects a non-enforced event', async () => {
      adapter.enforced = false;
      forwardToSpool.mockResolvedValue(false);
      await expect(run()).resolves.toBeUndefined();
    });

    it('throws AnalyticsSourceError when an enforced event is rejected by the spool, and the default onHookError rethrows it', async () => {
      adapter.enforced = true;
      forwardToSpool.mockResolvedValue(false);
      await expect(run()).rejects.toThrow(AnalyticsSourceError);
    });

    it('calls finalize(false) before the fail-closed throw propagates', async () => {
      adapter.enforced = true;
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        finalize,
      });
      forwardToSpool.mockResolvedValue(false);
      await expect(run()).rejects.toThrow(AnalyticsSourceError);
      expect(finalize).toHaveBeenCalledWith(false);
    });

    it('does not throw when an enforced event is accepted by the spool', async () => {
      adapter.enforced = true;
      forwardToSpool.mockResolvedValue(true);
      await expect(run()).resolves.toBeUndefined();
    });

    it("under a policy answering 'pass', an enforced event the intake did not take goes on: no throw, one warn line, finalize(false)", async () => {
      adapter.enforced = true;
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({ decision: 'forward', payload: [{ a: 1 }], finalize });
      const onHookError = vi.spyOn(adapter as any, 'onHookError');
      forwardToSpool.mockResolvedValue(false);
      const { logger } = await import('@/utils/logger.js');

      await expect(
        adapter.processOtlpEvent(JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }] }), { ...deps, policy: new PassPolicy() })
      ).resolves.toBeUndefined();

      expect(onHookError).not.toHaveBeenCalled();
      expect(finalize).toHaveBeenCalledWith(false);
      expect(logger.warn).toHaveBeenCalledWith(
        '[fake] the analytics intake did not take the fake.event event; it is dropped and the hook goes on. Run `codemie proxy doctor`'
      );
    });

    it("under the local mode's policy, which answers 'pass', an enforced event the intake took logs no warn line", async () => {
      adapter.enforced = true;
      forwardToSpool.mockResolvedValue(true);
      const { logger } = await import('@/utils/logger.js');
      const { LocalPolicy } = await import('@/cli/commands/shared/analytics-collection/local-policy.js');

      await adapter.processOtlpEvent(JSON.stringify({ cwd: '/repo', payload: [{ a: 1 }] }), { ...deps, policy: new LocalPolicy(async () => true) });

      expect(forwardToSpool).toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('the analytics intake did not take'));
    });

    it('honors a successful retry for an enforced event, without throwing', async () => {
      adapter.enforced = true;
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({
        decision: 'forward',
        payload: [{ a: 1 }],
        retryOnce: true,
      });
      forwardToSpool.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await expect(run()).resolves.toBeUndefined();
      expect(forwardToSpool).toHaveBeenCalledTimes(2);
    });
  });

  describe('onHookError override', () => {
    it('is invoked with the thrown error and the parsed hook input', async () => {
      adapter.enforced = true;
      forwardToSpool.mockResolvedValue(false);
      const onHookError = vi.spyOn(adapter as any, 'onHookError').mockResolvedValue(undefined);
      await run({ cwd: '/repo' });
      expect(onHookError).toHaveBeenCalledWith(expect.any(AnalyticsSourceError), expect.objectContaining({ cwd: '/repo' }));
    });

    it('swallows the error and resolves when overridden to not rethrow', async () => {
      adapter.enforced = true;
      forwardToSpool.mockResolvedValue(false);
      vi.spyOn(adapter as any, 'onHookError').mockResolvedValue(undefined);
      await expect(run()).resolves.toBeUndefined();
    });

    it('is not invoked when ensureOtlpProxy throws: a daemon-start failure is non-blocking', async () => {
      ensureOtlpProxy.mockRejectedValueOnce(new Error('daemon start failed'));
      const onHookError = vi.spyOn(adapter as any, 'onHookError').mockResolvedValue(undefined);
      await run();
      expect(onHookError).not.toHaveBeenCalled();
    });
  });

  describe('durable evidence stamping (EPMCDME-16440)', () => {
    class StampAdapter extends FakeAdapter {
      inputs: { organization?: string; routing: { routed: boolean; routing_proof: 'proven' | 'unproven' } } | undefined = {
        organization: 'Acme',
        routing: { routed: true, routing_proof: 'proven' },
      };
      protected override extractHookContext(input: FakeInput): Context {
        return { ...super.extractHookContext(input), evidenceInputs: this.inputs };
      }
    }
    let home: string;
    let prevHome: string | undefined;
    const readRecords = () => {
      const dir = evidenceDir();
      const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
      return names.map((n) => JSON.parse(readFileSync(join(dir, n), 'utf-8')) as Record<string, unknown>);
    };

    beforeEach(() => {
      prevHome = process.env['CODEMIE_HOME'];
      home = mkdtempSync(join(tmpdir(), 'ev-'));
      process.env['CODEMIE_HOME'] = home;
      // A home with a connection record and no stored destination: a login-less hook is lost as before the stored destination.
      readConnectionRecordMock.mockResolvedValue({ version: 1, profile: 'work', updatedAt: 'x' });
      adapter = new StampAdapter();
    });

    it('with neither a connection record nor a stored destination, a login-less hook holds its batch instead of losing it (AC18)', async () => {
      readConnectionRecordMock.mockResolvedValue(null);
      resolveHookCredentialsMock.mockResolvedValue(null);
      await run({ sessionId: 's-held', payload: [{ session_id: 's-held' }] });
      expect(forwardToSpool).not.toHaveBeenCalled();
      const { hasPendingOwnerSession } = await import('../evidence/owner-pending.js');
      expect(await hasPendingOwnerSession('s-held')).toBe(true);
    });
    afterEach(() => {
      if (prevHome === undefined) delete process.env['CODEMIE_HOME'];
      else process.env['CODEMIE_HOME'] = prevHome;
      rmSync(home, { recursive: true, force: true });
    });

    it('awaits context enrichment before stamping and building the batch', async () => {
      vi.spyOn(adapter as any, 'extractHookContext').mockResolvedValue({
        cwd: '/repo', sessionId: 'async-session',
        evidenceInputs: { organization: 'AsyncOrg', routing: { routed: true, routing_proof: 'proven' } },
      });
      await run({ sessionId: 'async-session', payload: [{ session_id: 'async-session' }] });
      expect(readRecords()[0]).toMatchObject({ session_id: 'async-session', organization: 'AsyncOrg' });
      expect(forwardToSpool).toHaveBeenCalledWith(expect.any(Array), 'fake', { evidenceV: 1 });
    });

    it.each([
      [false, false], [false, true], [true, false], [true, true],
    ])('loss reporting never acknowledges or retries source data (enforced=%s, transport throws=%s)', async (enforced, transportThrows) => {
      adapter.enforced = enforced;
      resolveHookCredentialsMock.mockResolvedValue(null);
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({ decision: 'forward', payload: [{ a: 1 }], retryOnce: true });
      if (transportThrows) forwardToSpool.mockRejectedValue(new Error('loss transport failed'));
      else forwardToSpool.mockResolvedValue(true);
      const result = run({ sessionId: 's1' });
      if (enforced) await expect(result).rejects.toThrow(AnalyticsSourceError);
      else await expect(result).resolves.toBeUndefined();
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
      expect(forwardToSpool).toHaveBeenCalledWith([], 'fake', {
        evidenceLoss: { sessionId: 's1', reason: 'no_credentials', events: 1 },
      });
    });

    it("a failed stamp on an enforced hook throws under a policy answering 'pass' too", async () => {
      adapter.enforced = true;
      resolveHookCredentialsMock.mockResolvedValue(null);
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({ decision: 'forward', payload: [{ a: 1 }] });

      await expect(
        adapter.processOtlpEvent(JSON.stringify({ cwd: '/repo', sessionId: 's1', payload: [{ a: 1 }] }), { ...deps, policy: new PassPolicy() })
      ).rejects.toThrow(AnalyticsSourceError);
    });

    it('stamps a record, marks the envelope with evidence_v 1 and adds no event field', async () => {
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(forwardToSpool).toHaveBeenCalledWith(expect.any(Array), 'fake', { evidenceV: 1 });
      expect(Object.keys(forwarded()[0])).not.toContain('evidence_v');
      const [rec] = readRecords();
      expect(rec).toMatchObject({
        routed_via_codemie: true,
        routing_proof: 'proven',
        organization: 'Acme',
        project: 'proj-1',
        project_source: 'profile',
        repo_key: 'git.example.com/org/repo',
        api_identity: 'https://api',
      });
      expect(JSON.stringify(rec)).not.toContain('secret');
    });

    it('CR-005: project_source describes the project actually used; an env project that is not the config project has no attributable source', async () => {
      process.env['CODEMIE_PROJECT'] = 'env-project'; // config says proj-1
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(readRecords()[0]).toMatchObject({ project: 'env-project', project_source: 'none' });
      expect(resolveProjectOriginMock).not.toHaveBeenCalled();
    });

    it('a configured-wins adapter stamps the configured project, with its config origin, over a native shell value', async () => {
      class ClaudeStamp extends StampAdapter {
        protected override readonly configuredProjectWins = true;
      }
      adapter = new ClaudeStamp();
      process.env['CODEMIE_PROJECT'] = 'env-project';
      await run({ sessionId: 's9', payload: [{ session_id: 's9' }] });
      expect(readRecords()[0]).toMatchObject({ project: 'proj-1', project_source: 'profile' });
    });

    it('CR-005: a project equal to the config project takes the config origin, asked with the real profile locality, in every launch mode', async () => {
      resolveProjectOriginMock.mockResolvedValue('linked_folder');
      await run({ sessionId: 's2', payload: [{ session_id: 's2' }] });
      expect(readRecords()[0]).toMatchObject({ project: 'proj-1', project_source: 'linked_folder' });
      expect(resolveProjectOriginMock).toHaveBeenCalledWith('/repo', undefined); // profile in use
    });

    it('CR-005: an origin lookup failure degrades to none instead of failing the stamp', async () => {
      resolveProjectOriginMock.mockRejectedValue(new Error('malformed local config'));
      await run({ sessionId: 's3', payload: [{ session_id: 's3' }] });
      expect(readRecords()[0]).toMatchObject({ project: 'proj-1', project_source: 'none' });
    });

    it('keeps the record project when the project changes mid-session; a later pin never overrides it', async () => {
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      configLoadMock.mockResolvedValue({ codeMieProject: 'proj-2' });
      readPinnedProjectNameMock.mockResolvedValue({ project: 'pinned-other' });
      process.env['CODEMIE_PROJECT'] = 'env-other';
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(forwarded().map((e) => e['codemie_project_name'])).toEqual(['proj-1', 'proj-1']);
      expect(readRecords()).toHaveLength(1);
    });

    it.each([
      ['no credentials', () => resolveHookCredentialsMock.mockResolvedValue(null)],
      ['unparsable api url', () => resolveHookCredentialsMock.mockResolvedValue(cookieAuth({ codemie_access_token: tokenWith({ email: 'dev@example.com' }) }, 'not a url'))],
      // A login without an owner is normally held for replay (owner-pending.test.ts); with an API URL that cannot key a hold, there is nothing to hold.
      ['no owner and nothing to hold', () => resolveHookCredentialsMock.mockResolvedValue(cookieAuth({ s: 'x' }, 'not a url'))],
    ])('enqueues nothing and logs a reason code when %s', async (_n, arrange) => {
      arrange();
      const { logger } = await import('@/utils/logger.js');
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      // Nothing enqueued; the dropped events are recorded as a visible loss (empty batch, no events).
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
      expect(forwardToSpool).toHaveBeenCalledWith([], 'fake', { evidenceLoss: expect.objectContaining({ sessionId: 's1', events: 1 }) });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('evidence record unavailable'));
    });

    it.each([
      ['enforced hook', true, true],
      ['unenforced hook', false, false],
    ])('a failed stamp on an %s throws only when enforced, and never commits the finalize cursor', async (_n, enforced, throws) => {
      adapter.enforced = enforced;
      resolveHookCredentialsMock.mockResolvedValue(null);
      const finalize = vi.fn(async () => {});
      vi.spyOn(adapter as any, 'evaluate').mockResolvedValue({ decision: 'forward', payload: [{ a: 1 }], finalize });
      const result = run({ sessionId: 's1' });
      if (throws) await expect(result).rejects.toThrow(AnalyticsSourceError);
      else await expect(result).resolves.toBeUndefined();
      expect(forwardToSpool).not.toHaveBeenCalled(); // a finalize hook is re-derived next time: no loss marker either
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(finalize).toHaveBeenCalledWith(false);
    });

    it('enqueues nothing when the record at the key is corrupt, and never rewrites it', async () => {
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      const dir = evidenceDir();
      const file = join(dir, readdirSync(dir).filter((n) => n.endsWith('.json'))[0]);
      writeFileSync(file, '{not json');
      forwardToSpool.mockClear();
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(forwardToSpool).toHaveBeenCalledTimes(1);
      expect(forwardToSpool.mock.calls[0][0]).toEqual([]);
      expect(forwardToSpool.mock.calls[0][2]).toMatchObject({ evidenceLoss: { reason: 'stamp_invalid' } });
      expect(readFileSync(file, 'utf-8')).toBe('{not json');
    });

    it('CR001: a blocking decision is emitted before any stamp, so a stamp failure can never lose a block', async () => {
      resolveHookCredentialsMock.mockResolvedValue(null); // every stamp would fail
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await run({ sessionId: 's1', block: true, payload: [{ session_id: 's1' }] });
      expect(log).toHaveBeenCalledWith(JSON.stringify({ decision: 'block', reason: 'nope', hookSpecificOutput: { x: 1 } }));
      expect(forwardToSpool).not.toHaveBeenCalled(); // no stamp attempt, so no loss report either
    });

    it('CR001: at the evidence cap the hook evicts an idle non-pending record and stamps instead of dropping the event', async () => {
      process.env['CODEMIE_EVIDENCE_RECORD_MAX_FILES'] = '1';
      try {
        await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
        await run({ sessionId: 's2', payload: [{ session_id: 's2' }] });
        expect(readRecords().map((r) => r['session_id'])).toEqual(['s2']);
        expect(forwardToSpool).toHaveBeenCalledTimes(2);
        for (const c of forwardToSpool.mock.calls) expect(c[2]).toEqual({ evidenceV: 1 }); // both sent, neither reported lost
      } finally {
        delete process.env['CODEMIE_EVIDENCE_RECORD_MAX_FILES'];
      }
    });

    it('CR001: a dropped event with a cursor to protect (finalize) is retried by the next hook, so no loss is reported', async () => {
      resolveHookCredentialsMock.mockResolvedValue(null);
      (adapter as FakeAdapter).evaluate = async () => ({ decision: 'forward', payload: [{ session_id: 's1' }], finalize: async () => undefined });
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(forwardToSpool).not.toHaveBeenCalled();
    });

    describe('events held until the daemon is up (EPMCDME-17854)', () => {
      class HoldAdapter extends StampAdapter {
        protected override holdsUntilDelivered(): boolean {
          return true;
        }
      }
      const held = () => {
        const root = pendingOwnerDir();
        return existsSync(root)
          ? readdirSync(root).flatMap((d) => readdirSync(join(root, d)).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(root, d, f), 'utf-8')) as Record<string, any>))
          : [];
      };
      const finalize = vi.fn(async () => undefined);
      const unreachable = (reached: boolean) =>
        forwardToSpool.mockImplementation((async (_e: unknown, _n: string, opts?: { undelivered?: { value: boolean } }) => {
          if (opts?.undelivered) opts.undelivered.value = reached;
          return false;
        }) as never);
      const start = () => {
        (adapter as FakeAdapter).evaluate = async () => ({ decision: 'forward', payload: [{ session_id: 's1', type: 'a' }, { session_id: 's1', type: 'b' }], finalize });
        return run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      };

      beforeEach(() => {
        adapter = new HoldAdapter();
        finalize.mockClear();
      });

      it('holds the exact built batch when the daemon was not reached, accepts it for the cursor, and records the session', async () => {
        const { credentialFingerprint } = await import('@/providers/core/credential-owner.js');
        unreachable(true);
        await start();

        const sent = forwardToSpool.mock.calls[0][0] as Record<string, unknown>[];
        const [entry, ...more] = held();
        expect(more).toEqual([]);
        expect(entry).toMatchObject({ session_id: 's1', agentName: 'fake', api_identity: expect.any(String) });
        expect(entry.events.map((e: Record<string, unknown>) => e['event_id'])).toEqual(sent.map((e) => e['event_id']));
        expect(entry.events).toEqual(sent); // same bytes: hook-time facts and ids, nothing rebuilt
        expect(entry.fields).not.toHaveProperty('owner_hash');
        expect(readRecords()).toHaveLength(1); // evidence persisted at hook time
        expect(finalize).toHaveBeenCalledWith(true);
        // bound to the exact login that stamped the record, and marked so replay lands it behind live hooks of the session
        const stamping = (await resolveHookCredentialsMock.mock.results[0].value) as import('@/providers/plugins/sso/auth/types.js').SSOAuth;
        expect(entry.fp).toBe(credentialFingerprint(stamping));
        expect(entry.undelivered).toBe(true);
        // the options keep the evidence marker the daemon needs and ask the transport to report an unreceived batch
        expect(forwardToSpool.mock.calls[0][2]).toMatchObject({ evidenceV: 1, undelivered: { value: expect.any(Boolean) } });
      });

      it('round trip: the daemon replay accepts the held entry for the stamping login, once, with the hook-time batch, and the record is untouched', async () => {
        unreachable(true);
        (adapter as HoldAdapter).inputs = { routing: { routed: true, routing_proof: 'proven' }, collection_generation: 0 } as never; // a recorded scope, as Claude Code stamps
        await start();
        const sent = forwardToSpool.mock.calls[0][0] as Record<string, unknown>[];
        const stamping = (await resolveHookCredentialsMock.mock.results[0].value) as import('@/providers/plugins/sso/auth/types.js').SSOAuth;
        const recordsBefore = readRecords();
        expect(held()).toHaveLength(1);

        const { processPendingOwner } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.js');
        const { streamFile } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
        await processPendingOwner(stamping);
        await processPendingOwner(stamping); // a later tick finds nothing left to replay

        expect(held()).toEqual([]);
        const lines = readFileSync(streamFile('s1', 'hooks'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as { agentName: string; hookEvent: string; evidence_v?: number });
        const spooled = lines.map((l) => JSON.parse(l.hookEvent) as Record<string, unknown>);
        expect(lines.every((l) => l.agentName === 'fake' && l.evidence_v === 1)).toBe(true);
        expect(spooled.map((e) => e['event_id'])).toEqual(sent.map((e) => e['event_id'])); // each id once, in order
        expect(spooled).toEqual(sent.map((e) => ({ ...e, user_email: 'dev@example.com', developer_name: 'dev@example.com', identity_source: 'jwt' }))); // hook-time facts kept
        expect(readRecords()).toEqual(recordsBefore); // the session keeps the record its later hooks will find
      });

      it('fresh-start recovery: the event identity is the stamping login even though the daemon state appears or is absent at field resolution', async () => {
        const creds = cookieAuth({ codemie_access_token: tokenWith({ email: 'dev@example.com' }) }, 'https://api');
        // Only the recorded-profile lookup finds the login (no daemon state); a plain lookup, as event fields would make, finds nothing.
        resolveHookCredentialsMock.mockImplementation(async (opts?: { recordedProfile?: boolean }) => (opts?.recordedProfile ? creds : null));
        (adapter as HoldAdapter).inputs = { routing: { routed: true, routing_proof: 'proven' }, recoverWithoutDaemon: true } as never;
        resolveIdentityMock.mockClear();
        await start();
        expect(resolveIdentityMock).toHaveBeenCalledWith(creds, expect.anything());
        expect(forwarded().every((e) => e['user_email'] === 'dev@example.com')).toBe(true);
        expect(resolveHookCredentialsMock).toHaveBeenCalledTimes(1);
      });

      it('a sibling hook (no recovery opt-in) still resolves its event identity itself, with the default lookup', async () => {
        resolveHookCredentialsMock.mockClear();
        await start();
        expect(resolveHookCredentialsMock.mock.calls).toEqual([[{ recordedProfile: false }], []]); // stamp, then the event identity lookup
      });

      it('an earlier attempt that may have been received keeps the batch out of the queue even when the retry is refused', async () => {
        const calls: boolean[] = [false, true]; // first: timeout (may have been spooled), then the daemon refuses
        forwardToSpool.mockImplementation((async (_e: unknown, _n: string, opts?: { undelivered?: { value: boolean } }) => {
          if (opts?.undelivered) opts.undelivered.value = calls.shift() ?? true;
          return false;
        }) as never);
        (adapter as FakeAdapter).evaluate = async () => ({ decision: 'forward', payload: [{ session_id: 's1', type: 'a' }], retryOnce: true, finalize });
        await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
        expect(forwardToSpool).toHaveBeenCalledTimes(2);
        expect(held()).toEqual([]);
        expect(finalize).toHaveBeenCalledWith(false);
      });

      it("a proxy-origin session's held entry stores the record's own project as project_at_cwd", async () => {
        readPinnedProjectNameMock.mockResolvedValue({ project: 'proxy-p', origin: 'proxy' });
        unreachable(true);
        await start();
        const [entry] = held();
        expect(entry.fields).toMatchObject({ project: 'proxy-p', po: 'p', project_source: 'profile' });
        expect(entry.project_at_cwd).toBe('proxy-p');
      });

      it("a proxy-origin session held for its owner stores the project as project_at_cwd; a cwd one keeps the folder's", async () => {
        resolveHookCredentialsMock.mockResolvedValue(cookieAuth({ session: 'opaque' }, 'https://api'));
        readPinnedProjectNameMock.mockResolvedValue({ project: 'proxy-p', origin: 'proxy' });
        await start();
        expect(held()).toEqual([expect.objectContaining({ project_at_cwd: 'proxy-p', fields: expect.objectContaining({ po: 'p' }) })]);

        readPinnedProjectNameMock.mockResolvedValue({ project: 'pinned-cwd' });
        await run({ sessionId: 's2', payload: [{ session_id: 's2' }] });
        const second = held().find((e) => e.session_id === 's2');
        expect(second?.project_at_cwd).toBe('proj-1');
        expect(second?.fields).not.toHaveProperty('po');
      });

      it('a fresh start with no login is kept until the session has a record, then sent ahead of the hook that makes it (EPMCDME-18043)', async () => {
        const { readUnresolvedStart } = await import('../evidence/unresolved-start.js');
        resolveHookCredentialsMock.mockResolvedValue(null);
        await start();

        expect(forwardToSpool).not.toHaveBeenCalled(); // not lost: no loss report either
        expect(held()).toEqual([]);
        expect(readRecords()).toEqual([]);
        expect(await readUnresolvedStart('s1', 'fake')).toMatchObject({ payload: [{ type: 'a' }, { type: 'b' }] });

        resolveHookCredentialsMock.mockResolvedValue(cookieAuth({ codemie_access_token: tokenWith({ email: 'dev@example.com' }) }, 'https://api'));
        forwardToSpool.mockResolvedValue(true);
        (adapter as FakeAdapter).evaluate = async () => ({ decision: 'forward', payload: [{ session_id: 's1', type: 'prompt' }] });
        await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });

        const sent = forwardToSpool.mock.calls[0][0] as Record<string, unknown>[];
        expect(sent.map((e) => e['type'])).toEqual(['a', 'b', 'prompt']);
        expect(readRecords()).toHaveLength(1);
        expect(await readUnresolvedStart('s1', 'fake')).toBeUndefined(); // released once the batch was accepted
      });

      it('a hook that is not a fresh start with no login is not kept: nothing is held and the source stays uncommitted', async () => {
        class NotAStart extends StampAdapter {}
        adapter = new NotAStart();
        resolveHookCredentialsMock.mockResolvedValue(null);
        const { readUnresolvedStart } = await import('../evidence/unresolved-start.js');
        await start();
        expect(await readUnresolvedStart('s1', 'fake')).toBeUndefined();
        expect(forwardToSpool).not.toHaveBeenCalled();
        expect(held()).toEqual([]);
        expect(finalize).toHaveBeenCalledWith(false);
      });

      it('holds once when every attempt was refused', async () => {
        unreachable(true);
        (adapter as FakeAdapter).evaluate = async () => ({ decision: 'forward', payload: [{ session_id: 's1', type: 'a' }], retryOnce: true, finalize });
        await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
        expect(forwardToSpool).toHaveBeenCalledTimes(2);
        expect(held()).toHaveLength(1);
        expect(finalize).toHaveBeenCalledWith(true);
      });

      it('asks for the recorded-profile login only when the start recovers without a daemon', async () => {
        for (const recover of [true, undefined]) {
          resolveHookCredentialsMock.mockClear();
          (adapter as HoldAdapter).inputs = { routing: { routed: true, routing_proof: 'proven' }, ...(recover ? { recoverWithoutDaemon: true as const } : {}) } as never;
          await start();
          expect(resolveHookCredentialsMock).toHaveBeenCalledWith({ recordedProfile: recover === true });
        }
      });

      it('does not hold when delivery is ambiguous (the daemon may have spooled the batch)', async () => {
        unreachable(false);
        await start();
        expect(held()).toEqual([]);
        expect(finalize).toHaveBeenCalledWith(false);
      });

      it('does not hold when the daemon accepted the batch', async () => {
        await start();
        expect(held()).toEqual([]);
        expect(finalize).toHaveBeenCalledWith(true);
      });

      it('a hold that cannot be written is not accepted, so the cursor stays and the next start retries', async () => {
        unreachable(true);
        mkdirSync(join(home, 'analytics'), { recursive: true });
        writeFileSync(join(home, 'analytics', 'state'), 'not a directory'); // the queue directory cannot be created
        await start();
        expect(finalize).toHaveBeenCalledWith(false);
      });

      it('an adapter that does not opt in never holds', async () => {
        adapter = new StampAdapter();
        unreachable(true);
        await start();
        expect(held()).toEqual([]);
        expect(finalize).toHaveBeenCalledWith(false);
      });
    });

    it('stamps nothing for an untracked project and leaves the event path unchanged', async () => {
      (adapter as FakeAdapter).tracked = false;
      await run({ sessionId: 's1' });
      expect(forwardToSpool).not.toHaveBeenCalled();
      expect(ensureOtlpProxy).not.toHaveBeenCalled();
      expect(readRecords()).toEqual([]);
    });

    it('an adapter without evidence inputs keeps the legacy, unmarked path', async () => {
      (adapter as StampAdapter).inputs = undefined;
      await run({ sessionId: 's1', payload: [{ session_id: 's1' }] });
      expect(forwardToSpool).toHaveBeenCalledWith(expect.any(Array), 'fake');
      expect(readRecords()).toEqual([]);
    });
  });
  describe('prompt reduction (EPMCDME-17748)', () => {
    const roots: string[] = [];
    const makeRepo = (flag: boolean): { repo: string; cwd: string } => {
      const repo = mkdtempSync(join(tmpdir(), 'otlp-reduction-repo-'));
      roots.push(repo);
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, '.codemie'));
      if (flag) writeFileSync(join(repo, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
      const cwd = join(repo, 'packages', 'x');
      mkdirSync(cwd, { recursive: true });
      hasLocalConfigMock.mockImplementation(async (dir: string) => dir === repo);
      return { repo, cwd };
    };
    const payload = (): Record<string, unknown>[] => [{
      command_name: 'review-pr',
      prompt: '/review-pr !456 secret',
      prompt_source: 'user',
      tool_input: { command: 'cat secrets.txt' },
      error: 'boom with detail',
      future_field: 'private text',
      future_list: ['a', 'b'],
    }];

    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    it('reduces an event from a monorepo subdirectory when the project flag sits at the repo root', async () => {
      const { cwd } = makeRepo(true);
      detectGitBranchMock.mockResolvedValue('feature/EPMCDME-17748-private-name');
      await run({ cwd, prompt: '/review-pr !456 secret', payload: payload() });
      const [event] = forwarded();
      expect(event).toMatchObject({
        prompt_body: expect.stringMatching(/^\/review-pr !456 · (Put review-pr on the job|Handed it over to review-pr|Let review-pr run the show)$/),
        analytics_reduction: true,
        git_branch: 'EPMCDME-17748',
        story_id: 'EPMCDME-17748',
        story_source: 'branch',
        platform: 'fake-platform',
        prompt: 'REDACTED:PROMPT',
        tool_input: 'REDACTED:TOOL-INPUT',
        error: 'REDACTED:ERROR',
        future_field: 'REDACTED:FUTURE-FIELD',
        future_list: ['REDACTED:FUTURE-LIST'],
      });
    });

    it('reduces when a nested .codemie without the flag sits between the cwd and the root that has it (CR-002)', async () => {
      const { repo, cwd } = makeRepo(true);
      mkdirSync(join(cwd, '.codemie'));
      writeFileSync(join(cwd, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, activeProfile: 'p', profiles: {} }));
      hasLocalConfigMock.mockImplementation(async (dir: string) => dir === repo || dir === cwd);
      await run({ cwd, prompt: '/review-pr !456 secret', payload: payload() });
      expect(forwarded()[0]).toMatchObject({ analytics_reduction: true, prompt: 'REDACTED:PROMPT' });
    });

    it('reduces when only the CLAUDE_PROJECT_DIR project has the flag and the hook cwd is elsewhere (CR-003)', async () => {
      const { repo } = makeRepo(true);
      const elsewhere = mkdtempSync(join(tmpdir(), 'otlp-reduction-elsewhere-'));
      roots.push(elsewhere);
      process.env['CLAUDE_PROJECT_DIR'] = repo;
      await run({ cwd: elsewhere, prompt: '/review-pr !456 secret', payload: payload() });
      expect(forwarded()[0]).toMatchObject({ analytics_reduction: true, prompt: 'REDACTED:PROMPT' });
    });

    it('asks for a keyed event id only when the event is reduced (CR-004)', async () => {
      const reduced = makeRepo(true);
      await run({ cwd: reduced.cwd, prompt: 'plain prompt', payload: payload() });
      expect(adapter.idOptions.every((options) => options?.reduced === true)).toBe(true);
      expect(adapter.idOptions.length).toBeGreaterThan(0);

      adapter.idOptions.length = 0;
      const plain = makeRepo(false);
      await run({ cwd: plain.cwd, prompt: 'plain prompt', payload: payload() });
      expect(adapter.idOptions.length).toBeGreaterThan(0);
      expect(adapter.idOptions.every((options) => options?.reduced === false)).toBe(true);
    });

    it('keeps opaque runtime ids and the CLI version, but redacts user identity on a reduced event', async () => {
      const { cwd } = makeRepo(true);
      await run({
        cwd,
        payload: [{
          tool_use_id: 'toolu_01ABC',
          agent_id: 'agent-123',
          codemie_cli_version: '1.2.3',
          user_email: 'dev@example.com',
        }],
      });
      expect(forwarded()[0]).toMatchObject({
        analytics_reduction: true,
        tool_use_id: 'toolu_01ABC',
        agent_id: 'agent-123',
        codemie_cli_version: '1.2.3',
        user_email: 'REDACTED:USER-EMAIL',
      });
    });

    it('keeps the same story id as a run with reduction off (event ids are keyed digests when reduced)', async () => {
      detectGitBranchMock.mockResolvedValue('feature/EPMCDME-17748-private-name');
      const on = makeRepo(true);
      await run({ cwd: on.cwd, prompt: '/review-pr !456 secret', payload: payload() });
      const off = makeRepo(false);
      await run({ cwd: off.cwd, prompt: '/review-pr !456 secret', payload: payload() });
      const [reduced, plain] = forwarded();
      expect(reduced['story_id']).toBe(plain['story_id']);
      expect(plain).not.toHaveProperty('analytics_reduction');
      expect(plain['git_branch']).toBe('feature/EPMCDME-17748-private-name');
      expect(plain['tool_input']).toBe('{"command":"cat secrets.txt"}');
      expect(plain['prompt_body']).toBe('/review-pr !456 secret');
    });

    it('a branch without a ticket key becomes REDACTED:BRANCH', async () => {
      const { cwd } = makeRepo(true);
      detectGitBranchMock.mockResolvedValue('my-private-branch');
      await run({ cwd, payload: [{ a: 1 }] });
      expect(forwarded()[0]['git_branch']).toBe('REDACTED:BRANCH');
    });

    it('keeps a session reduced after its cwd leaves the opted-in project, and leaves other sessions alone', async () => {
      const on = makeRepo(true);
      await run({ cwd: on.cwd, sessionId: 'sticky-session', prompt: '/review-pr !456 secret', payload: payload() });
      const off = makeRepo(false);
      await run({ cwd: off.cwd, sessionId: 'sticky-session', prompt: '/review-pr !456 secret', payload: payload() });
      await run({ cwd: off.cwd, sessionId: 'other-session', prompt: '/review-pr !456 secret', payload: payload() });
      const [first, later, other] = forwarded();
      expect(first).toMatchObject({ analytics_reduction: true });
      expect(later).toMatchObject({ analytics_reduction: true, prompt: 'REDACTED:PROMPT', tool_input: 'REDACTED:TOOL-INPUT' });
      expect(JSON.stringify(later)).not.toContain('secret');
      expect(other).not.toHaveProperty('analytics_reduction');
      expect(other['prompt_body']).toBe('/review-pr !456 secret');
    });

    it('the global setting alone turns reduction on', async () => {
      const { cwd } = makeRepo(false);
      mkdirSync(join(isolatedHome.dir, '.codemie'), { recursive: true });
      const globalFile = join(isolatedHome.dir, '.codemie', 'codemie-cli.config.json');
      writeFileSync(globalFile, JSON.stringify({ analytics: { promptReduction: true } }));
      try {
        await run({ cwd, payload: payload() });
        expect(forwarded()[0]).toMatchObject({ analytics_reduction: true, future_field: 'REDACTED:FUTURE-FIELD' });
      } finally {
        rmSync(globalFile, { force: true });
      }
    });
  });
});
