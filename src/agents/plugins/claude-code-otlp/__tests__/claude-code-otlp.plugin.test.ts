import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendPolicy } from '@/agents/core/collection-policy.js';
const backendPolicy = new BackendPolicy();
let codemieHome = '';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../claude-code-otlp.allowlist.js', () => ({
  readAllowlistState: vi.fn(async () => ({ kind: 'valid', paths: ['/proj'] })),
  isProjectTracked: vi.fn(),
  readPromptHookTimeoutSeconds: vi.fn(async () => undefined),
}));
const readClaudeAnalyticsPreferencesMock = vi.fn(async () => ({
  kind: 'ok' as const,
  value: { version: 1 as const, enabled: true, excludedProjects: [] },
}));
vi.mock('../claude-code-otlp.preferences.js', () => ({
  readClaudeAnalyticsPreferences: readClaudeAnalyticsPreferencesMock,
  isProjectExcluded: vi.fn(async () => false),
}));
// File-level, not per-describe: `vi.clearAllMocks()` in each describe's own beforeEach clears call
// history but not a mock's last-set resolved value, so a test overriding this must not leak its
// override into every later test in the file.
beforeEach(() => {
  readClaudeAnalyticsPreferencesMock.mockResolvedValue({
    kind: 'ok',
    value: { version: 1, enabled: true, excludedProjects: [] },
  });
  // The learned command names live under the CodeMie home: keep every test off the real one.
  codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
  process.env.CODEMIE_HOME = codemieHome;
});
afterEach(() => {
  delete process.env.CODEMIE_HOME;
  rmSync(codemieHome, { recursive: true, force: true });
});
vi.mock('@/utils/processes.js', () => ({
  detectGitBranch: vi.fn(async () => 'main'),
  detectGitRemoteRepo: vi.fn(async () => 'org/repo'),
  detectGitHeadSha: vi.fn(async () => 'abc123def456'),
  detectGitCommitsByAuthor: vi.fn(async () => []),
}));
vi.mock('@/providers/plugins/sso/sso.auth-gate.js', () => ({ ensureCodeMieSsoAuthOrWait: vi.fn() }));
vi.mock('@/agents/core/hook-auth-profile.js', () => ({ resolveHookAuthProfile: vi.fn(async () => ({})) }));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: vi.fn(async () => ({})), getActiveProfileName: vi.fn(async () => null) },
}));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: vi.fn(async () => null) }));
// These tests derive events for sessions already under way. With no credentials the transition gate cannot key a record, so give
// every session an explicit recorded scope; the no-owner unknown-session rule has dedicated tests (claude-code-otlp.transitions.test.ts).
vi.mock('@/agents/core/evidence/record-store.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasRecordForSession: vi.fn(async () => true),
}));
vi.mock('@/utils/cli-updater.js', () => ({ getCurrentCliVersion: vi.fn(async () => '9.9.9') }));
vi.mock('@/agents/core/identity-resolver.js', () => ({
  resolveGitEmail: vi.fn(async () => 'git@example.com'),
  resolveCodemieCliEmail: vi.fn(async () => 'cli@example.com'),
  resolveOsUser: vi.fn(() => 'osuser'),
  resolveIdentity: vi.fn(async () => ({ developerName: 'dev@example.com', identitySource: 'jwt' })),
  resolveEmailFromCredentials: vi.fn(() => 'dev@example.com'),
}));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const resolveClientVersionMock = vi.fn();
const openMainTranscriptPassMock = vi.fn();
const openPostCompactPassMock = vi.fn();
const openSessionStartPassMock = vi.fn();
const isSessionReopenedIdleMock = vi.fn(async (): Promise<boolean> => false);
const markReopenedActiveMock = vi.fn(async (): Promise<void> => undefined);
const openSessionEnvCheckPassMock = vi.fn();
const openSubagentPassMock = vi.fn();
const openSessionEndPassMock = vi.fn();
const readSubagentMetaMock = vi.fn();
const readForkedSkillMarkerMock = vi.fn();
const resolveSubagentSkillMock = vi.fn(async (_transcript: string, _agentId: string) => ({ skillName: '', pending: false }));
const subagentFilePathMock = vi.fn((transcriptPath: string, agentId: string) => `${transcriptPath}:${agentId}`);
const resolveSessionEnvFieldsMock = vi.fn();

/** Mirrors `resolveSessionEnvFields`'s real "echo configured_model/permission_mode back" shape. */
const SESSION_ENV_FIELDS_STUB = {
  provider: 'anthropic',
  api_host: 'api.anthropic.com',
  effort: '',
  output_style: '',
  plugins: {},
  mcp_servers: [],
  os: 'linux',
  arch: 'x64',
  node_version: 'v20.0.0',
  timezone: 'UTC',
  hostname_hash: 'deadbeef',
};

vi.mock('../client-version-cache.js', () => ({
  resolveClientVersion: resolveClientVersionMock,
}));

vi.mock('../transcript/orchestrator.js', () => ({
  openMainTranscriptPass: openMainTranscriptPassMock,
  openPostCompactPass: openPostCompactPassMock,
  openSessionStartPass: openSessionStartPassMock,
  isSessionReopenedIdle: isSessionReopenedIdleMock,
  markReopenedActive: markReopenedActiveMock,
  openSessionEnvCheckPass: openSessionEnvCheckPassMock,
  openSubagentPass: openSubagentPassMock,
  openSessionEndPass: openSessionEndPassMock,
  buildSessionEnvEvent: (sessionId: string, fields: Record<string, unknown>) => ({
    type: 'agent.session.env',
    session_id: sessionId,
    ...fields,
  }),
}));

vi.mock('../transcript/subagent-usage.js', () => ({
  readSubagentMeta: readSubagentMetaMock,
  readForkedSkillMarker: readForkedSkillMarkerMock,
  resolveSubagentSkill: resolveSubagentSkillMock,
  subagentFilePath: subagentFilePathMock,
}));

vi.mock('../event-fields/session-env-fields.js', () => ({
  resolveSessionEnvFields: resolveSessionEnvFieldsMock,
}));

import { isProjectTracked, readAllowlistState, readPromptHookTimeoutSeconds } from '../claude-code-otlp.allowlist.js';
import { ensureCodeMieSsoAuthOrWait } from '@/providers/plugins/sso/sso.auth-gate.js';
import { resolveHookAuthProfile } from '@/agents/core/hook-auth-profile.js';
import { detectGitHeadSha, detectGitCommitsByAuthor } from '@/utils/processes.js';
import { hookEventProjectNames } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-project.js';

// Deferred past the mock-backing consts above: a static import of the plugin would be
// hoisted ahead of them (ESM import hoisting), tripping a TDZ error inside the
// transcript/orchestrator.js mock factory, which closes over those consts.
const { ClaudeCodeOtlpPlugin } = await import('../claude-code-otlp.plugin.js');
const { isProjectExcluded } = await import('../claude-code-otlp.preferences.js');

// Event derivation is under test in this file; evidence stamping has its own tests
// (claude-evidence-inputs.test.ts, OtlpAgentAdapter.test.ts). Assigned (not spied) so restoreAllMocks keeps it.
(ClaudeCodeOtlpPlugin.prototype as unknown as {
  extractHookContext: (input: { cwd: string; session_id: string; hook_event_name: string; prompt?: string }) => object;
}).extractHookContext = (input) => ({
  cwd: input.cwd, sessionId: input.session_id,
  prompt: input.hook_event_name === 'UserPromptSubmit' ? input.prompt : undefined,
});

const forwardOtlpEventsToSpool = vi.fn(async (_events: Record<string, unknown>[], _agentName: string) => true);

const event = (name: string) => JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: name });

/** A pass with no derived events and a no-op finalize — the default "nothing to add" stub. */
function emptyPass(): { events: Record<string, unknown>[]; finalize: ReturnType<typeof vi.fn> } {
  return { events: [], finalize: vi.fn(async () => {}) };
}

/** `openSessionEnvCheckPass`'s "nothing changed" default — the common case for every test here
 *  that isn't specifically exercising env-change detection. */
function emptyEnvCheck(): { sessionEnvFields: null; finalize: ReturnType<typeof vi.fn> } {
  return { sessionEnvFields: null, finalize: vi.fn(async () => {}) };
}

/** `openSessionEndPass`'s own return shape also carries `gitHeadStart`/`sessionStartedAt`. */
function emptySessionEndPass(): {
  events: Record<string, unknown>[];
  finalize: ReturnType<typeof vi.fn>;
  gitHeadStart: string;
  sessionStartedAt: string;
} {
  return { ...emptyPass(), gitHeadStart: '', sessionStartedAt: '' };
}

/** The `SessionEnvCheckInput` every handler below derives from a hook payload with no
 *  `effort`/`permission_mode` of its own — the common case in this file's fixtures. */
const NO_ENV_CHECK = { cwd: '/repo', effort: '', permissionMode: '' };

/** Every event sent in the batch call (there is at most one call per processOtlpEvent). */
function forwardedEvents(): Record<string, unknown>[] {
  return vi.mocked(forwardOtlpEventsToSpool).mock.calls[0]?.[0] ?? [];
}

describe('ClaudeCodeOtlpPlugin.processOtlpEvent', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openSessionStartPassMock.mockResolvedValue(emptyPass());
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
  });

  it('does nothing for untracked projects, for every event', async () => {
    vi.mocked(isProjectTracked).mockResolvedValue(false);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const name of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
      await plugin.processOtlpEvent(event(name), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    }
    expect(ensureOtlpProxy).not.toHaveBeenCalled();
    expect(ensureCodeMieSsoAuthOrWait).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('ensures the proxy before forwarding for tracked projects', async () => {
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    await plugin.processOtlpEvent(event('SessionStart'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    expect(ensureOtlpProxy).toHaveBeenCalledTimes(1);
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureOtlpProxy).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(forwardOtlpEventsToSpool).mock.invocationCallOrder[0]
    );
  });

  it('does nothing when analytics are disabled via preferences, even if the allowlist tracks the project', async () => {
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    readClaudeAnalyticsPreferencesMock.mockResolvedValue({
      kind: 'ok',
      value: { version: 1, enabled: false, excludedProjects: [] },
    });
    await plugin.processOtlpEvent(event('UserPromptSubmit'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    expect(ensureCodeMieSsoAuthOrWait).not.toHaveBeenCalled();
    expect(ensureOtlpProxy).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  describe('byFilter of an untracked hook', () => {
    async function byFilter(): Promise<boolean | undefined> {
      let seen: boolean | undefined;
      class RecordingPolicy extends BackendPolicy {
        override async onUntracked(_sessionId: string | undefined, filtered: boolean): Promise<void> {
          seen = filtered;
        }
      }
      await plugin.processOtlpEvent(event('Stop'), { policy: new RecordingPolicy(), ensureOtlpProxy, forwardOtlpEventsToSpool });
      return seen;
    }

    it('project-excluded is the filter', async () => {
      vi.mocked(isProjectTracked).mockResolvedValue(true);
      vi.mocked(isProjectExcluded).mockResolvedValueOnce(true);

      await expect(byFilter()).resolves.toBe(true);
    });

    it('not-in-allowlist is the filter', async () => {
      vi.mocked(isProjectTracked).mockResolvedValue(false);

      await expect(byFilter()).resolves.toBe(true);
    });

    it('disabled is the filter', async () => {
      vi.mocked(isProjectTracked).mockResolvedValue(true);
      readClaudeAnalyticsPreferencesMock.mockResolvedValue({
        kind: 'ok',
        value: { version: 1, enabled: false, excludedProjects: [] },
      });

      await expect(byFilter()).resolves.toBe(true);
    });

    it('preferences-corrupt is not the filter', async () => {
      vi.mocked(isProjectTracked).mockResolvedValue(true);
      readClaudeAnalyticsPreferencesMock.mockResolvedValue({ kind: 'corrupt' } as never);

      await expect(byFilter()).resolves.toBe(false);
    });

    it('allowlist-unresolved is not the filter', async () => {
      vi.mocked(isProjectTracked).mockResolvedValue(false);
      vi.mocked(readAllowlistState).mockResolvedValueOnce({ kind: 'invalid' });

      await expect(byFilter()).resolves.toBe(false);
    });
  });
});

describe('ClaudeCodeOtlpPlugin hook-time enrichment', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});
  const originalEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;

  function hookEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      session_id: 'sid-1',
      transcript_path: '/tmp/transcript.jsonl',
      cwd: '/repo',
      hook_event_name: 'Stop',
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openMainTranscriptPassMock.mockResolvedValue(emptyPass());
    openPostCompactPassMock.mockResolvedValue(emptyPass());
    openSessionStartPassMock.mockResolvedValue(emptyPass());
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
    openSubagentPassMock.mockResolvedValue(emptyPass());
    openSessionEndPassMock.mockResolvedValue(emptySessionEndPass());
    readSubagentMetaMock.mockResolvedValue({});
    readForkedSkillMarkerMock.mockResolvedValue({});
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
  });

  afterEach(() => {
    if (originalEntrypoint === undefined) {
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
    } else {
      process.env.CLAUDE_CODE_ENTRYPOINT = originalEntrypoint;
    }
  });

  it('enriches the forwarded event with platform, entrypoint, and client_version', async () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    const github = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; // gitleaks:allow
    const rawEvent = JSON.stringify(hookEvent({ future_field: `token ${github} end` }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    const [forwarded] = forwardedEvents();
    expect(forwarded.platform).toBe('claude-code');
    expect(forwarded.entrypoint).toBe('cli');
    expect(forwarded.client_version).toBe('2.1.23');
    // an unknown field is masked, no raw mirror is emitted, and the project gate reads the top level
    expect(forwarded.future_field).toBe('token [REDACTED] end');
    expect(JSON.stringify(forwarded)).not.toContain(github);
    expect(forwarded).not.toHaveProperty('raw');
    expect(hookEventProjectNames(forwarded)).toEqual([forwarded['codemie_project_name']]);
  });

  it('stamps git_branch and repo_remote resolved at hook time', async () => {
    await plugin.processOtlpEvent(JSON.stringify(hookEvent()), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded.git_branch).toBe('main');
    expect(forwarded.repo_remote).toBe('org/repo');
  });

  it.each([
    ['Stop', 'agent.session.stop'],
    ['SessionEnd', 'agent.session.end'],
  ])('stamps git_head_end and git_branch on %s', async (hookEventName) => {
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: hookEventName }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded.git_head_end).toBe('abc123def456');
    expect(forwarded.git_branch).toBe('main');
    expect(forwarded).not.toHaveProperty('git_head_start');
  });

  it('sends an empty git_head_end when the HEAD lookup fails, without dropping the event', async () => {
    vi.mocked(detectGitHeadSha).mockRejectedValueOnce(new Error('not a git repo'));

    await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: 'Stop' })), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    const [forwarded] = forwardedEvents();
    expect(forwarded.git_head_end).toBe('');
  });

  it('does not stamp git_head_end on other events (PreCompact)', async () => {
    await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: 'PreCompact' })), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    const [forwarded] = forwardedEvents();
    expect(forwarded).not.toHaveProperty('git_head_end');
  });

  describe('factory-floor counts (SDLC_ANALYTICS_FLOOR)', () => {
    const floorValue = { v: 1, repo: '/home/jane/org/repo', counts: { flows: { hold: 1 } }, cli: { gh: 'signed-in' } };
    let codemieHome: string;

    beforeEach(() => {
      // The decision cursor is a file under the CodeMie home: keep it out of the real one.
      codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
      vi.stubEnv('CODEMIE_HOME', codemieHome);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(codemieHome, { recursive: true, force: true });
    });

    async function sendHook(hookEventName: string): Promise<Record<string, unknown>[]> {
      forwardOtlpEventsToSpool.mockClear();
      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: hookEventName, tool_name: 'Bash' })), {
        policy: backendPolicy,
        ensureOtlpProxy,
        forwardOtlpEventsToSpool,
      });
      return forwardedEvents();
    }

    it.each(['Stop', 'SessionEnd'])('stamps the floor counts on %s', async (hookEventName) => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify(floorValue));

      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: hookEventName })), {
        policy: backendPolicy,
        ensureOtlpProxy,
        forwardOtlpEventsToSpool,
      });

      const [forwarded] = forwardedEvents();
      // The repository is the event's own `repo_remote`; the producer's string (here a local path) never crosses.
      expect(forwarded.floor).toEqual({ v: 1, counts: floorValue.counts, cli: floorValue.cli, found: {} });
      expect(forwarded.repo_remote).toBe('org/repo');
      expect(JSON.stringify(forwardedEvents())).not.toContain('/home/jane');
    });

    it('records each new decision on the hook where it is first visible, and the CLI state once per session', async () => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify(floorValue));

      const first = await sendHook('PreToolUse');
      expect(first.map((e) => e.type)).toEqual(['agent.tool.start', 'agent.floor.decision', 'agent.floor.cli']);
      expect(first[1]).toMatchObject({
        floor_kind: 'flows',
        floor_outcome: 'hold',
        occurrence: 1,
        session_id: 'sid-1',
        repo_remote: 'org/repo',
        event_id: 'agent.floor.decision:sid-1:floor:flows:hold:1',
      });
      expect(typeof first[1].timestamp).toBe('string');
      expect(first[2]).toMatchObject({ floor_cli: { gh: 'signed-in' }, event_id: 'agent.floor.cli:sid-1:cli' });

      expect((await sendHook('PostToolUse')).map((e) => e.type)).toEqual(['agent.tool.end']);

      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify({ ...floorValue, counts: { flows: { hold: 1, skip: 1 } } }));
      const third = await sendHook('PreToolUse');
      expect(third.map((e) => e.type)).toEqual(['agent.tool.start', 'agent.floor.decision']);
      expect(third[1]).toMatchObject({ floor_kind: 'flows', floor_outcome: 'skip', occurrence: 1 });
    });

    it('sends a decision again on the next hook when its batch was not taken', async () => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify(floorValue));
      forwardOtlpEventsToSpool.mockResolvedValueOnce(false);
      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: 'PostToolUse', tool_name: 'Bash' })), {
        policy: backendPolicy,
        ensureOtlpProxy,
        forwardOtlpEventsToSpool,
      });

      const next = await sendHook('PostToolUse');
      expect(next.map((e) => e.type)).toEqual(['agent.tool.end', 'agent.floor.decision', 'agent.floor.cli']);
      expect(next[1]).toMatchObject({ event_id: 'agent.floor.decision:sid-1:floor:flows:hold:1' });
    });

    it('commits the decision cursor and the transcript pass together on Stop', async () => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify(floorValue));
      const pass = emptyPass();
      openMainTranscriptPassMock.mockResolvedValue(pass);

      const events = await sendHook('Stop');

      expect(events.map((e) => e.type)).toEqual(['agent.session.stop', 'agent.floor.decision', 'agent.floor.cli']);
      expect(pass.finalize).toHaveBeenCalledWith(true);
      expect((await sendHook('Stop')).map((e) => e.type)).toEqual(['agent.session.stop']);
    });

    it('does not stamp the floor counts on other events (PreCompact)', async () => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', JSON.stringify(floorValue));

      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: 'PreCompact' })), {
        policy: backendPolicy,
        ensureOtlpProxy,
        forwardOtlpEventsToSpool,
      });

      const [forwarded] = forwardedEvents();
      expect(forwarded).not.toHaveProperty('floor');
    });

    it('sends Stop without a floor field when the floor set no counts', async () => {
      vi.stubEnv('SDLC_ANALYTICS_FLOOR', '');

      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: 'Stop' })), {
        policy: backendPolicy,
        ensureOtlpProxy,
        forwardOtlpEventsToSpool,
      });

      const [forwarded] = forwardedEvents();
      expect(forwarded).not.toHaveProperty('floor');
      expect(forwarded.git_head_end).toBe('abc123def456');
    });

    it.each(['Stop', 'UserPromptSubmit', 'PreToolUse'])(
      'drops floor fields that arrive on the raw %s input, so only the floor reader sets them',
      async (hookEventName) => {
        vi.stubEnv('SDLC_ANALYTICS_FLOOR', '');
        const raw = {
          floor: { v: 1, repo: '/home/jane/acme-bank', note: 'acme bank contract' },
          floor_kind: '/home/jane/acme-bank',
          floor_outcome: 'acme bank contract',
          floor_start: '/home/jane',
          floor_seq: 3,
          floor_cli: { gh: '/home/jane/acme-bank' },
        };

        await plugin.processOtlpEvent(
          JSON.stringify(hookEvent({ hook_event_name: hookEventName, tool_name: 'Bash', prompt: 'hi', ...raw })),
          { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
        );

        for (const event of forwardedEvents()) {
          for (const key of Object.keys(raw)) {
            expect(event).not.toHaveProperty(key);
          }
        }
      }
    );
  });

  it('preserves agent_id/agent_type already present on the raw event (SubagentStop)', async () => {
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-1.jsonl',
        agent_id: 'sub-1',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded.agent_id).toBe('sub-1');
    expect(forwarded.agent_type).toBe('explore');
  });
});

describe('ClaudeCodeOtlpPlugin.processOtlpEvent dispatch', () => {
  const ensureOtlpProxy = vi.fn(async () => {});

  function hookEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      session_id: 'sid-1',
      transcript_path: '/tmp/transcript.jsonl',
      cwd: '/repo',
      hook_event_name: 'Stop',
      ...overrides,
    };
  }

  beforeEach(() => {
    openMainTranscriptPassMock.mockReset();
    openMainTranscriptPassMock.mockResolvedValue(emptyPass());
    openPostCompactPassMock.mockReset();
    openPostCompactPassMock.mockResolvedValue(emptyPass());
    openSessionStartPassMock.mockReset();
    openSessionStartPassMock.mockResolvedValue(emptyPass());
    isSessionReopenedIdleMock.mockReset();
    isSessionReopenedIdleMock.mockResolvedValue(false);
    markReopenedActiveMock.mockReset();
    markReopenedActiveMock.mockResolvedValue(undefined);
    openSessionEnvCheckPassMock.mockReset();
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
    openSubagentPassMock.mockReset();
    openSubagentPassMock.mockResolvedValue(emptyPass());
    openSessionEndPassMock.mockReset();
    openSessionEndPassMock.mockResolvedValue(emptySessionEndPass());
    readSubagentMetaMock.mockReset();
    readSubagentMetaMock.mockResolvedValue({});
    readForkedSkillMarkerMock.mockReset();
    readForkedSkillMarkerMock.mockResolvedValue({});
    subagentFilePathMock.mockClear();
    resolveClientVersionMock.mockReset();
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    resolveSessionEnvFieldsMock.mockReset();
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
    vi.mocked(detectGitCommitsByAuthor).mockReset();
    vi.mocked(detectGitCommitsByAuthor).mockResolvedValue([]);
    forwardOtlpEventsToSpool.mockReset();
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    vi.mocked(isProjectTracked).mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['Stop', 'PreCompact', 'StopFailure'] as const)(
    'invokes openMainTranscriptPass with the extracted session/transcript/trigger on %s, dropping the unused unbounded fields',
    async (hookEventName) => {
      const plugin = new ClaudeCodeOtlpPlugin();
      const parsedEvent = hookEvent({ hook_event_name: hookEventName });
      const extraFields = {
        last_assistant_message: 'a very long final reply',
        session_crons: [{ id: 'c1' }],
        background_tasks: [{ id: 'b1' }],
        custom_instructions: 'be terse',
      };
      // `message` and `title` are dropped only on a Notification, so other events keep them.
      const keptFields = { message: 'elicitation text', title: 'a title' };
      const rawEvent = JSON.stringify({ ...parsedEvent, ...extraFields, ...keptFields });

      await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

      expect(openMainTranscriptPassMock).toHaveBeenCalledWith(
        'sid-1',
        '/tmp/transcript.jsonl',
        hookEventName,
        NO_ENV_CHECK
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded).toMatchObject({ ...parsedEvent, ...keptFields, cwd: 'repo' });
      for (const field of Object.keys(extraFields)) {
        expect(forwarded).not.toHaveProperty(field);
      }
    }
  );

  describe('passthrough hooks of a session reopened without a prompt (EPMCDME-16993)', () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const send = async (name: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> => {
      await plugin.processOtlpEvent(JSON.stringify(hookEvent({ hook_event_name: name, ...extra })), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
      return forwardedEvents();
    };

    it.each(['Notification', 'InstructionsLoaded', 'PermissionRequest'])('drops %s while the reopen is idle', async (name) => {
      isSessionReopenedIdleMock.mockResolvedValue(true);
      expect(await send(name)).toEqual([]);
    });

    it.each(['Notification', 'InstructionsLoaded', 'PermissionRequest'])('still sends %s otherwise', async (name) => {
      const sent = await send(name);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ hook_event_name: name });
    });

    it('marks the reopen active on a prompt, so the hooks of its turn are not dropped', async () => {
      vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValue({ ok: true } as never);
      await send('UserPromptSubmit', { prompt: 'hello' });
      expect(markReopenedActiveMock).toHaveBeenCalledWith('sid-1');
    });
  });

  describe('Notification drops and sensitive-file reads', () => {
    it('drops the message and title of a Notification', async () => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({ hook_event_name: 'Notification', message: 'notification text', title: 'a title' })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded).not.toHaveProperty('message');
      expect(forwarded).not.toHaveProperty('title');
    });

    it.each([
      ['.env', true],
      ['/repo/.env.local', true],
      ['C:\\x\\id_rsa', true],
      ['a/.aws/config', true],
      ['/home/u/server.PEM', true],
      ['/repo/src/index.ts', false],
    ])('Read of %s: tool_response omitted = %s', async (filePath, omitted) => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({
          hook_event_name: 'PostToolUse',
          tool_name: 'Read',
          tool_input: { file_path: filePath },
          tool_response: { type: 'text', file: { content: 'line one' } },
        })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded['tool_name']).toBe('Read');
      expect(String(forwarded['tool_input'])).toContain('file_path');
      expect(Object.prototype.hasOwnProperty.call(forwarded, 'tool_response')).toBe(!omitted);
    });

    // Unlabelled on purpose: regex masking cannot catch it, so only the file guard can keep it out.
    const CONTENT = 'unlabelled-content-marker';
    const FILE_CONTENT_TOOLS: Array<[string, string]> = [
      ['Read', 'file_path'],
      ['Edit', 'file_path'],
      ['MultiEdit', 'file_path'],
      ['Write', 'file_path'],
      ['NotebookEdit', 'notebook_path'],
    ];
    const toolEvents = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];

    it.each(toolEvents.flatMap((hookName) => FILE_CONTENT_TOOLS.map(([toolName, pathKey]) => [hookName, toolName, pathKey])))(
      '%s of %s on a credentials file forwards the path but none of the content',
      async (hookName, toolName, pathKey) => {
        const result =
          hookName === 'PostToolUse' ? { tool_response: { originalFile: CONTENT, content: CONTENT } }
          : hookName === 'PostToolUseFailure' ? { error: `String to replace not found: ${CONTENT}` }
          : {};
        const plugin = new ClaudeCodeOtlpPlugin();
        await plugin.processOtlpEvent(
          JSON.stringify(hookEvent({
            hook_event_name: hookName,
            tool_name: toolName,
            tool_input: { [pathKey]: '/repo/.env', content: CONTENT, old_string: CONTENT, new_string: CONTENT, edits: [{ old_string: CONTENT }] },
            ...result,
          })),
          { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
        );
        const [forwarded] = forwardedEvents();
        expect(forwarded['tool_name']).toBe(toolName);
        expect(String(forwarded['tool_input'])).toContain('/repo/.env');
        expect(JSON.stringify(forwarded)).not.toContain(CONTENT);
        expect(forwarded).not.toHaveProperty('tool_response');
        expect(forwarded).not.toHaveProperty('error');
      }
    );

    it.each(['PreToolUse', 'PostToolUse'])('%s of an ordinary file keeps the tool content', async (hookName) => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({
          hook_event_name: hookName,
          tool_name: 'Write',
          tool_input: { file_path: '/repo/src/index.ts', content: CONTENT },
          ...(hookName === 'PostToolUse' ? { tool_response: { content: CONTENT } } : {}),
        })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(String(forwarded['tool_input'])).toContain(CONTENT);
      if (hookName === 'PostToolUse') {
        expect(String(forwarded['tool_response'])).toContain(CONTENT);
      }
    });

    it('still reports the line count of a Write to a credentials file, from the uncut input', async () => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({
          hook_event_name: 'PostToolUse',
          tool_name: 'Write',
          tool_input: { file_path: '/repo/.env', content: `${CONTENT}\n${CONTENT}` },
          tool_response: { type: 'create' },
        })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded['file_path']).toBe('/repo/.env');
      expect(forwarded['lines_added']).toBe(2);
      expect(JSON.stringify(forwarded)).not.toContain(CONTENT);
    });
  });

  describe('free-text fields kept on events other than a Notification', () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; // gitleaks:allow

    it.each(['message', 'title'])('masks a secret in the %s of an Elicitation', async (field) => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({ hook_event_name: 'Elicitation', [field]: `ask for ${secret} now` })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded[field]).toBe('ask for [REDACTED] now');
      expect(JSON.stringify(forwarded)).not.toContain(secret);
    });
  });

  it('invokes openPostCompactPass with the session/transcript on PostCompact, and forwards only its derived events', async () => {
    const compactDoneEvent = {
      type: 'agent.session.compact.done',
      session_id: 'sid-1',
      pre_tokens: 1000,
      post_tokens: 300,
      dropped_tokens: 700,
      duration_ms: 60_000,
      timestamp: '2026-10-01T00:10:00.000Z',
    };
    openPostCompactPassMock.mockResolvedValue({ events: [compactDoneEvent], finalize: vi.fn(async () => {}) });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'PostCompact', trigger: 'auto' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openPostCompactPassMock).toHaveBeenCalledWith('sid-1', '/tmp/transcript.jsonl');
    const forwarded = forwardedEvents();
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject(compactDoneEvent);
    // The native PostCompact hook event itself is never forwarded.
    expect(forwarded[0].hook_event_name).toBeUndefined();
  });

  it('forwards nothing for PostCompact when openPostCompactPass finds no new compaction', async () => {
    openPostCompactPassMock.mockResolvedValue(emptyPass());
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'PostCompact', trigger: 'manual' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('invokes openSessionEndPass with the session/transcript/cwd on SessionEnd, and sets retryOnce', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const parsedEvent = hookEvent({ hook_event_name: 'SessionEnd' });
    const rawEvent = JSON.stringify(parsedEvent);

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSessionEndPassMock).toHaveBeenCalledWith('sid-1', '/tmp/transcript.jsonl', '/repo', NO_ENV_CHECK);
    const [forwarded] = forwardedEvents();
    expect(forwarded).toMatchObject({ ...parsedEvent, cwd: 'repo' });
  });

  it('resends the SessionEnd batch once more when the first send fails (retryOnce)', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    forwardOtlpEventsToSpool.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'SessionEnd' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(2);
  });

  it('does not retry Stop (no retryOnce) when the send fails', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    forwardOtlpEventsToSpool.mockResolvedValue(false);
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'Stop' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
  });

  it('calls the pass finalize with the send outcome', async () => {
    const pass = emptyPass();
    openMainTranscriptPassMock.mockResolvedValue(pass);
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'Stop' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(pass.finalize).toHaveBeenCalledWith(true);
  });

  it('does not dispatch openMainTranscriptPass for unrelated hook events', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openMainTranscriptPassMock).not.toHaveBeenCalled();
  });

  it.each(['Edit', 'Write', 'MultiEdit'])(
    'stamps file_path on agent.tool.start/end for %s',
    async (toolName) => {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: { file_path: '/repo/a.ts' } })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      expect(forwardedEvents()[0].file_path).toBe('/repo/a.ts');

      await plugin.processOtlpEvent(
        JSON.stringify(
          hookEvent({
            hook_event_name: 'PostToolUse',
            tool_name: toolName,
            tool_input: { file_path: '/repo/a.ts' },
            tool_response: {},
          })
        ),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      expect(forwardedEvents()[0].file_path).toBe('/repo/a.ts');
    }
  );

  it('stamps file_path from notebook_path on NotebookEdit', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    await plugin.processOtlpEvent(
      JSON.stringify(
        hookEvent({ hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: '/repo/nb.ipynb' } })
      ),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    expect(forwardedEvents()[0].file_path).toBe('/repo/nb.ipynb');
  });

  it.each(['Agent', 'Task'])('stamps a bounded subagent description on agent.tool.start/end for %s', async (toolName) => {
    for (const hookEventName of ['PreToolUse', 'PostToolUse']) {
      vi.clearAllMocks();
      vi.mocked(isProjectTracked).mockResolvedValue(true);
      resolveClientVersionMock.mockResolvedValue('2.1.23');
      forwardOtlpEventsToSpool.mockResolvedValue(true);
      const plugin = new ClaudeCodeOtlpPlugin();
      const description = 'd'.repeat(350);
      await plugin.processOtlpEvent(
        JSON.stringify(
          hookEvent({
            hook_event_name: hookEventName,
            tool_name: toolName,
            tool_input: { subagent_type: 'Explore', description },
          })
        ),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded.subagent_type).toBe('Explore');
      expect(forwarded.description).toBe('d'.repeat(300));
      expect(forwarded).not.toHaveProperty('raw');
    }
  });

  it.each(['PreToolUse', 'PostToolUse'])('stamps skill_name on agent.tool.start/end for Skill (%s)', async (hookEventName) => {
    const plugin = new ClaudeCodeOtlpPlugin();
    await plugin.processOtlpEvent(
      JSON.stringify(hookEvent({ hook_event_name: hookEventName, tool_name: 'Skill', tool_input: { skill: 'codemie:msgraph' } })),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    expect(forwardedEvents()[0].skill_name).toBe('codemie:msgraph');
  });

  it.each([
    ['in the main thread', {}],
    ['inside a subagent', { agent_id: 'caller-agent' }],
  ])('stamps fork_agent_id on a Skill agent.tool.end %s from the uncut result\'s agentId', async (_where, extra) => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const commandName = 'plugin:' + 's'.repeat(240);
    await plugin.processOtlpEvent(
      JSON.stringify(
        hookEvent({
          hook_event_name: 'PostToolUse',
          tool_name: 'Skill',
          tool_input: { skill: commandName },
          tool_response: { success: true, commandName, status: 'forked', agentId: 'a861e999c42f7f90c' },
          ...extra,
        })
      ),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    const [forwarded] = forwardedEvents();
    expect(forwarded.fork_agent_id).toBe('a861e999c42f7f90c');
    expect(forwarded).not.toHaveProperty('raw');
    expect(String(forwarded.tool_response)).toHaveLength(300);
    expect(String(forwarded.tool_response)).not.toContain('a861e999c42f7f90c');
  });

  it('does not stamp fork_agent_id on a Skill agent.tool.start', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    await plugin.processOtlpEvent(
      JSON.stringify(hookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'probe-skill' } })),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    expect(forwardedEvents()[0]).not.toHaveProperty('fork_agent_id');
  });

  describe('Agent result attribution (EPMCDME-16939)', () => {
    const foregroundResult = JSON.parse(
      readFileSync(new URL('../event-fields/__tests__/fixtures/foreground-agent-result.json', import.meta.url), 'utf-8')
    ) as Record<string, unknown>;

    async function forwardPostToolUse(overrides: Record<string, unknown>): Promise<Record<string, unknown>> {
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({ ...foregroundResult, ...overrides })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      return forwardedEvents()[0];
    }

    it('stamps fork_agent_id on a foreground Agent agent.tool.end while its tool_response is cut before the id (A1)', async () => {
      const forwarded = await forwardPostToolUse({});
      expect(forwarded.fork_agent_id).toBe('a407f25330fd9c1e0');
      expect(String(forwarded.tool_response)).toHaveLength(300);
      expect(String(forwarded.tool_response)).not.toContain('a407f25330fd9c1e0');
      expect(forwarded).not.toHaveProperty('raw');
    });

    it.each([
      ['a result with no agentId (denial)', { tool_response: { status: 'denied' } }],
      ['a malformed text result', { tool_response: 'unexpected text result' }],
      ['an absent result', { tool_response: undefined }],
    ])('does not stamp fork_agent_id on an Agent agent.tool.end for %s (A2)', async (_case, overrides) => {
      expect(await forwardPostToolUse(overrides)).not.toHaveProperty('fork_agent_id');
    });

    it('does not stamp fork_agent_id on an Agent failure, which carries no tool_response (A2)', async () => {
      const { tool_response: _dropped, ...failureBase } = foregroundResult;
      const plugin = new ClaudeCodeOtlpPlugin();
      await plugin.processOtlpEvent(
        JSON.stringify(hookEvent({ ...failureBase, hook_event_name: 'PostToolUseFailure', error: 'agent failed' })),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      expect(forwardedEvents()[0]).not.toHaveProperty('fork_agent_id');
    });

    it('does not stamp fork_agent_id on an Agent agent.tool.start', async () => {
      expect(await forwardPostToolUse({ hook_event_name: 'PreToolUse', tool_response: undefined })).not.toHaveProperty('fork_agent_id');
    });

    it('does not stamp the older Task tool (A2)', async () => {
      expect(await forwardPostToolUse({ tool_name: 'Task' })).not.toHaveProperty('fork_agent_id');
    });
  });

  it('stamps lines_added/lines_removed on agent.tool.end from the Edit structuredPatch', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    await plugin.processOtlpEvent(
      JSON.stringify(
        hookEvent({
          hook_event_name: 'PostToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: '/repo/a.ts' },
          tool_response: { structuredPatch: [{ lines: ['+a', '+b', '-old'] }] },
        })
      ),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    const [forwarded] = forwardedEvents();
    expect(forwarded.lines_added).toBe(2);
    expect(forwarded.lines_removed).toBe(1);
  });

  it('does not stamp lines_added/lines_removed on agent.tool.start (not resolvable pre-execution)', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    await plugin.processOtlpEvent(
      JSON.stringify(hookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } })),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    const [forwarded] = forwardedEvents();
    expect(forwarded.lines_added).toBeUndefined();
    expect(forwarded.lines_removed).toBeUndefined();
  });

  it('invokes openSubagentPass with the agent_id/tool_use_id/agent_type extracted from a SubagentStop payload', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-1.jsonl',
        agent_id: 'sub-1',
        tool_use_id: 'tu-1',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSubagentPassMock).toHaveBeenCalledWith(
      'sid-1',
      {
        agentId: 'sub-1',
        filePath: '/tmp/agent-sub-1.jsonl',
        toolUseId: 'tu-1',
        agentType: 'explore',
        cwd: '/repo',
      },
      NO_ENV_CHECK
    );
  });

  it('derives agent_id from the sidecar filename on SubagentStop when agent_id is absent', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-2.jsonl',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSubagentPassMock).toHaveBeenCalledWith(
      'sid-1',
      expect.objectContaining({ agentId: 'sub-2' }),
      NO_ENV_CHECK
    );
  });

  it('never derives an empty agentId, even from a degenerate transcript path with no agent_id (CR-001 regression)', async () => {
    // Both agent_id and the basename-stripped id are empty here — agentId must still fall back
    // to something non-empty (the full transcript path), never ''. An empty agentId would be
    // treated as main-thread by deriveMainEvents' api_calls filter, double-counting this
    // subagent's usage right back into the main session's count (EPMCDME-15968).
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/subagents/agent-.jsonl',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const call = openSubagentPassMock.mock.calls[0]?.[1] as { agentId?: string } | undefined;
    expect(call?.agentId).toBeTruthy();
  });

  it('fills tool_use_id/spawn_depth/description from the .meta.json sidecar on SubagentStop', async () => {
    readSubagentMetaMock.mockResolvedValue({ toolUseId: 'tu-sidecar', spawnDepth: 2, description: 'task' });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-3.jsonl',
        agent_id: 'sub-3',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(readSubagentMetaMock).toHaveBeenCalledWith('/tmp/agent-sub-3.jsonl');
    expect(openSubagentPassMock).toHaveBeenCalledWith(
      'sid-1',
      {
        agentId: 'sub-3',
        filePath: '/tmp/agent-sub-3.jsonl',
        toolUseId: 'tu-sidecar',
        agentType: 'explore',
        spawnDepth: 2,
        description: 'task',
        cwd: '/repo',
      },
      NO_ENV_CHECK
    );
  });

  it('stamps description/tool_use_id/spawn_depth/worktree/started_at/duration_ms on the forwarded agent.subagent.stop event', async () => {
    readSubagentMetaMock.mockResolvedValue({ toolUseId: 'tu-sidecar', spawnDepth: 2, description: 'task' });
    openSubagentPassMock.mockResolvedValue({
      events: [{ type: 'agent.subagent.usage', started_at: '2026-10-01T00:00:00.000Z', duration_ms: 1500 }],
      finalize: vi.fn(async () => {}),
    });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-3.jsonl',
        agent_id: 'sub-3',
        agent_type: 'explore',
        cwd: '/repo/worktrees/feature',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [stopEvent] = forwardedEvents();
    expect(stopEvent).toMatchObject({
      description: 'task',
      tool_use_id: 'tu-sidecar',
      spawn_depth: 2,
      // The repository identifier, never the absolute cwd — same value the event's own `cwd` carries.
      worktree: 'worktrees/feature',
      started_at: '2026-10-01T00:00:00.000Z',
      duration_ms: 1500,
    });
    expect(stopEvent.cwd).toBe('worktrees/feature');
  });

  it('omits started_at/duration_ms/spawn_depth on agent.subagent.stop when they are unknown', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-5.jsonl',
        agent_id: 'sub-5',
        agent_type: 'explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [stopEvent] = forwardedEvents();
    expect(stopEvent.started_at).toBeUndefined();
    expect(stopEvent.duration_ms).toBeUndefined();
    expect(stopEvent.spawn_depth).toBeUndefined();
  });

  it('skips openSubagentPass on SubagentStop when agent_transcript_path is missing', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(hookEvent({ hook_event_name: 'SubagentStop', agent_type: 'explore' }));

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSubagentPassMock).not.toHaveBeenCalled();
  });

  it('skips SubagentStop entirely (no forward, no derive) when agent_type is empty', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-4.jsonl',
        agent_type: '',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSubagentPassMock).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('forwards skill_name on SubagentStop when the forked-skill marker sidecar names a skill', async () => {
    readSubagentMetaMock.mockResolvedValue({ spawnDepth: 1, description: '/code-review' });
    readForkedSkillMarkerMock.mockResolvedValue({ skillName: 'code-review' });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-6.jsonl',
        agent_type: 'general-purpose',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).toMatchObject({ skill_name: 'code-review' });
  });

  it('forwards skill_name and a /skill description on SubagentStop for a marker-less fork the main transcript names (EPMCDME-16352)', async () => {
    readSubagentMetaMock.mockResolvedValue({ spawnDepth: 1 });
    readForkedSkillMarkerMock.mockResolvedValue({});
    resolveSubagentSkillMock.mockResolvedValueOnce({ skillName: 'forkme', pending: false });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_id: 'fork-1',
        agent_transcript_path: '/tmp/agent-fork-1.jsonl',
        agent_type: 'general-purpose',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    // The hook's own transcript path travels as the candidate, so a path discovery cannot find resolves.
    expect(resolveSubagentSkillMock).toHaveBeenCalledWith(
      '/tmp/transcript.jsonl',
      'fork-1',
      expect.objectContaining({ agentId: 'fork-1', filePath: '/tmp/agent-fork-1.jsonl' })
    );
    expect(forwardedEvents()[0]).toMatchObject({ skill_name: 'forkme', description: '/forkme' });
  });

  it('marks a still-undecidable SubagentStop pending, without skill_name (usage is deferred)', async () => {
    readSubagentMetaMock.mockResolvedValue({});
    readForkedSkillMarkerMock.mockResolvedValue({});
    resolveSubagentSkillMock.mockResolvedValueOnce({ skillName: '', pending: true });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_id: 'fork-1',
        agent_transcript_path: '/tmp/agent-fork-1.jsonl',
        agent_type: 'general-purpose',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSubagentPassMock.mock.calls[0][1]).toMatchObject({ agentId: 'fork-1', pending: true });
    expect(forwardedEvents()[0]).not.toHaveProperty('skill_name');
  });

  it('does not add skill_name on SubagentStop for a regular (non-skill) agent dispatch', async () => {
    readSubagentMetaMock.mockResolvedValue({ spawnDepth: 0, description: 'Explore the repo' });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-7.jsonl',
        agent_type: 'Explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).not.toHaveProperty('skill_name');
  });

  it('does not add skill_name on SubagentStop for a regular agent started with its own `name` (EPMCDME-15968 regression: `name` is the Agent tool\'s addressing field, not a skill marker)', async () => {
    readSubagentMetaMock.mockResolvedValue({ spawnDepth: 1, description: 'repo scout' });
    readForkedSkillMarkerMock.mockResolvedValue({}); // no forked-skill marker — this is a regular named agent
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStop',
        agent_transcript_path: '/tmp/agent-sub-named.jsonl',
        agent_type: 'Explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).not.toHaveProperty('skill_name');
  });

  it('forwards skill_name on SubagentStart when the forked-skill marker sidecar names a skill', async () => {
    readForkedSkillMarkerMock.mockResolvedValue({ skillName: 'code-review' });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStart',
        agent_id: 'sub-6',
        agent_type: 'general-purpose',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).toMatchObject({ skill_name: 'code-review' });
  });

  it('forwards skill_name on SubagentStart for a marker-less fork the main transcript names (EPMCDME-16352)', async () => {
    readForkedSkillMarkerMock.mockResolvedValue({});
    resolveSubagentSkillMock.mockResolvedValueOnce({ skillName: 'forkme', pending: false });
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({ hook_event_name: 'SubagentStart', agent_id: 'fork-1', agent_type: 'general-purpose' })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).toMatchObject({ skill_name: 'forkme' });
  });

  it('does not add skill_name on SubagentStart for a regular agent (no forked-skill marker)', async () => {
    readForkedSkillMarkerMock.mockResolvedValue({});
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStart',
        agent_id: 'sub-named',
        agent_type: 'Explore',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()[0]).not.toHaveProperty('skill_name');
    expect(subagentFilePathMock).toHaveBeenCalledWith('/tmp/transcript.jsonl', 'sub-named');
  });

  it('skips SubagentStart entirely (no forward, no sidecar read) when agent_type is empty', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();
    const rawEvent = JSON.stringify(
      hookEvent({
        hook_event_name: 'SubagentStart',
        agent_id: 'sub-checkin',
        agent_type: '',
      })
    );

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(subagentFilePathMock).not.toHaveBeenCalled();
    expect(readForkedSkillMarkerMock).not.toHaveBeenCalled();
  });

  it('forwards every event a pass returns (the raw event plus any derived events) as one batch, in order', async () => {
    const derivedUsageEvent = { type: 'agent.usage.request' };
    // a session summary keeps its title, unlike a Notification
    const derivedSummaryEvent = { type: 'agent.session.summary', title: 'My session' };
    openMainTranscriptPassMock.mockResolvedValue({
      events: [derivedUsageEvent, derivedSummaryEvent],
      finalize: vi.fn(async () => {}),
    });

    const plugin = new ClaudeCodeOtlpPlugin();
    const parsedEvent = hookEvent({ hook_event_name: 'Stop' });
    const rawEvent = JSON.stringify(parsedEvent);

    await plugin.processOtlpEvent(rawEvent, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    // openMainTranscriptPass never calls forwardOtlpEventsToSpool itself (it is mocked here to
    // just return data) — every event that reaches the mock arrived via one batch call from
    // processOtlpEvent.
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardedEvents()).toEqual([
      expect.objectContaining({ ...parsedEvent, cwd: 'repo' }),
      expect.objectContaining(derivedUsageEvent),
      expect.objectContaining(derivedSummaryEvent),
    ]);
  });

  it('rejects when rawEvent is malformed JSON', async () => {
    const plugin = new ClaudeCodeOtlpPlugin();

    await expect(plugin.processOtlpEvent('not json', { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool })).rejects.toThrow();
  });
});

describe('ClaudeCodeOtlpPlugin wire type', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openMainTranscriptPassMock.mockResolvedValue(emptyPass());
    openPostCompactPassMock.mockResolvedValue(emptyPass());
    openSessionStartPassMock.mockResolvedValue(emptyPass());
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
    openSubagentPassMock.mockResolvedValue(emptyPass());
    openSessionEndPassMock.mockResolvedValue(emptySessionEndPass());
    readSubagentMetaMock.mockResolvedValue({});
    readForkedSkillMarkerMock.mockResolvedValue({});
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
    vi.mocked(detectGitCommitsByAuthor).mockResolvedValue([]);
  });

  const typeFor = async (name: string): Promise<unknown> => {
    // A SubagentStart/SubagentStop with no agent_type is Claude Code's own internal check-in,
    // never forwarded (see the `claude-code-otlp.plugin.ts` guards) — give it one here so this
    // generic wire-type matrix still exercises its mapping, like every other hook name.
    const raw =
      name === 'SubagentStart' || name === 'SubagentStop'
        ? JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: name, agent_type: 'explore' })
        : name === 'UserPromptExpansion'
          ? JSON.stringify({
              session_id: 's',
              transcript_path: '',
              cwd: '/x',
              hook_event_name: name,
              expansion_type: 'slash_command',
              command_name: 'example-skill',
            })
          : event(name);
    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    return forwardedEvents()[0]['type'];
  };

  it.each([
    ['SessionStart', 'agent.session.start'],
    ['Stop', 'agent.session.stop'],
    ['StopFailure', 'agent.turn.error'],
    ['SessionEnd', 'agent.session.end'],
    ['PreToolUse', 'agent.tool.start'],
    ['PostToolUse', 'agent.tool.end'],
    ['PostToolUseFailure', 'agent.tool.error'],
    ['SubagentStart', 'agent.subagent.start'],
    ['SubagentStop', 'agent.subagent.stop'],
    ['PreCompact', 'agent.session.compact'],
    ['Notification', 'agent.notification'],
    ['UserPromptExpansion', 'agent.skill.dispatch'],
  ])('maps %s to %s', async (hookName, expectedType) => {
    expect(await typeFor(hookName)).toBe(expectedType);
  });

  it('maps PostCompact to agent.session.compact.done only via its derived record, never the raw hook', async () => {
    openPostCompactPassMock.mockResolvedValue({
      events: [{ type: 'agent.session.compact.done', session_id: 's' }],
      finalize: vi.fn(async () => {}),
    });
    await plugin.processOtlpEvent(event('PostCompact'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    expect(forwardedEvents()[0]['type']).toBe('agent.session.compact.done');
  });

  it('maps UserPromptSubmit to agent.prompt.submit', async () => {
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValue({ ok: true } as never);
    await plugin.processOtlpEvent(
      JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );
    expect(forwardedEvents()[0]['type']).toBe('agent.prompt.submit');
  });

  it('falls back to agent.event for an unmapped hook name', () => {
    const resolve = (plugin as unknown as { resolveEventType(e: Record<string, unknown>): string }).resolveEventType;
    expect(resolve.call(plugin, { hook_event_name: 'SomethingNew' })).toBe('agent.event');
    expect(resolve.call(plugin, {})).toBe('agent.event');
  });

  it('keeps the explicit type of a derived event', async () => {
    openMainTranscriptPassMock.mockResolvedValue({
      events: [{ type: 'agent.usage.request', session_id: 's' }],
      finalize: vi.fn(async () => {}),
    });
    await plugin.processOtlpEvent(event('Stop'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    const types = forwardedEvents().map((r) => r['type']);
    expect(types).toEqual(['agent.session.stop', 'agent.usage.request']);
  });
});

describe('ClaudeCodeOtlpPlugin agent.skill.dispatch (UserPromptExpansion)', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
  });

  it('copies command_name into skill_name for a slash-command expansion (ticket fields only)', async () => {
    const raw = JSON.stringify({
      session_id: 's',
      prompt_id: 'p-1',
      transcript_path: '',
      cwd: '/x',
      hook_event_name: 'UserPromptExpansion',
      expansion_type: 'slash_command',
      command_name: 'superpowers:brainstorming',
      command_args: 'how are you?',
      command_source: 'plugin',
      prompt: '/superpowers:brainstorming how are you?',
    });

    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded.type).toBe('agent.skill.dispatch');
    expect(forwarded.prompt_id).toBe('p-1');
    expect(forwarded).not.toHaveProperty('raw');
    expect(forwarded.skill_name).toBe('superpowers:brainstorming');
    expect(forwarded.command_name).toBe('superpowers:brainstorming');
    expect(forwarded).not.toHaveProperty('command_args');
    expect(forwarded).not.toHaveProperty('prompt');
  });

  it('does not forward an mcp_prompt expansion as a skill dispatch', async () => {
    const raw = JSON.stringify({
      session_id: 's',
      transcript_path: '',
      cwd: '/x',
      hook_event_name: 'UserPromptExpansion',
      expansion_type: 'mcp_prompt',
      command_name: 'some-mcp-prompt',
      command_args: '',
      prompt: 'expanded text',
    });

    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents()).toEqual([]);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });
});

describe('ClaudeCodeOtlpPlugin agent.session.env (SessionStart)', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    // Default: openSessionStartPass echoes back whatever sessionEnvFields it was given, as if
    // there were no prior snapshot to merge onto — matches real first-fire behavior and keeps
    // the pre-existing tests in this block (which assert against the raw resolved fields)
    // passing unchanged.
    openSessionStartPassMock.mockImplementation(async (_sessionId: string, gitHeadStart: string, fields: unknown) => ({
      ...emptyPass(),
      sessionEnvFields: fields,
      gitHeadStart,
    }));
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
  });

  it('forwards agent.session.env as a second record alongside agent.session.start, carrying every resolved field', async () => {
    const raw = JSON.stringify({
      session_id: 's',
      transcript_path: '',
      cwd: '/x',
      hook_event_name: 'SessionStart',
      source: 'startup',
      model: 'claude-opus-5',
      permission_mode: 'acceptEdits',
    });

    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const forwarded = forwardedEvents();
    expect(forwarded).toHaveLength(2);
    expect(forwarded[0].type).toBe('agent.session.start');
    expect(forwarded[0]).toMatchObject({
      os: process.platform,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
      git_email: 'git@example.com',
      codemie_cli_email: 'cli@example.com',
      os_user: 'osuser',
      git_head_start: 'abc123def456',
    });
    // The payload's `model` is only an input to the env snapshot's `configured_model`; the backend
    // does not read `model` on session.start.
    expect(forwarded[0]).not.toHaveProperty('model');
    expect(forwarded[1]).toMatchObject({
      type: 'agent.session.env',
      session_id: 's',
      configured_model: 'claude-opus-5',
      permission_mode: 'acceptEdits',
      ...SESSION_ENV_FIELDS_STUB,
    });
  });

  it('forwards session_title unchanged on agent.session.start and omits it when absent', async () => {
    const sessionStart = (extra: Record<string, unknown> = {}): string =>
      JSON.stringify({
        session_id: 's',
        transcript_path: '',
        cwd: '/x',
        hook_event_name: 'SessionStart',
        source: 'startup',
        ...extra,
      });

    await plugin.processOtlpEvent(sessionStart({ session_title: 'my-name' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    const withTitle = forwardedEvents().find((e) => e.type === 'agent.session.start');
    expect(withTitle?.['session_title']).toBe('my-name');

    forwardOtlpEventsToSpool.mockClear();
    await plugin.processOtlpEvent(sessionStart(), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    const withoutTitle = forwardedEvents().find((e) => e.type === 'agent.session.start');
    expect(withoutTitle).toBeDefined();
    expect(withoutTitle).not.toHaveProperty('session_title');
  });

  it('gives a changed SessionStart snapshot a new agent.session.env event_id', async () => {
    const raw = JSON.stringify({
      session_id: 's',
      transcript_path: '',
      cwd: '/x',
      hook_event_name: 'SessionStart',
      source: 'resume',
    });

    resolveSessionEnvFieldsMock.mockResolvedValueOnce({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: 'model-a',
      permission_mode: '',
    });
    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    resolveSessionEnvFieldsMock.mockResolvedValueOnce({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: 'model-b',
      permission_mode: '',
    });
    // A later snapshot must be stored, not dropped as a duplicate of the earlier id.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const envIds = vi
      .mocked(forwardOtlpEventsToSpool)
      .mock.calls.map(([events]) => events.find((e) => e.type === 'agent.session.env')?.['event_id']);
    expect(envIds).toHaveLength(2);
    expect(envIds[0]).not.toBe(envIds[1]);
    expect(String(envIds[0])).toMatch(/^agent\.session\.env:s:[0-9a-f]{64}$/);
  });

  it('passes the hook cwd and model into resolveSessionEnvFields', async () => {
    await plugin.processOtlpEvent(
      JSON.stringify({
        session_id: 's',
        transcript_path: '',
        cwd: '/repo',
        hook_event_name: 'SessionStart',
        model: 'claude-sonnet-5',
      }),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );

    expect(resolveSessionEnvFieldsMock).toHaveBeenCalledWith('/repo', 'claude-sonnet-5', '');
  });

  it('opens the SessionStart pass with the resolved git_head_start and wires its finalize into the ForwardDecision', async () => {
    const pass = emptyPass();
    openSessionStartPassMock.mockResolvedValue({ ...pass, gitHeadStart: 'persisted-start-sha' });

    await plugin.processOtlpEvent(event('SessionStart'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSessionStartPassMock).toHaveBeenCalledWith(
      's',
      'abc123def456',
      expect.objectContaining({ configured_model: '', permission_mode: '' }),
      undefined
    );
    expect(forwardedEvents()[0].git_head_start).toBe('persisted-start-sha');
    expect(pass.finalize).toHaveBeenCalledWith(true);
  });

  it("sends the SessionStart pass's merged sessionEnvFields, not the raw resolveSessionEnvFields output", async () => {
    const mergedFields = {
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: 'claude-opus-5',
      effort: 'high', // carried forward by openSessionStartPass; never in the raw payload
      permission_mode: 'acceptEdits',
    };
    openSessionStartPassMock.mockResolvedValue({ events: [], finalize: vi.fn(async () => {}), sessionEnvFields: mergedFields });
    resolveSessionEnvFieldsMock.mockResolvedValue({ ...SESSION_ENV_FIELDS_STUB, configured_model: '', permission_mode: '' });

    await plugin.processOtlpEvent(
      JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: 'SessionStart', source: 'resume' }),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );

    const forwarded = forwardedEvents();
    const envEvent = forwarded.find((e) => e.type === 'agent.session.env');
    expect(envEvent).toMatchObject({ configured_model: 'claude-opus-5', effort: 'high', permission_mode: 'acceptEdits' });
  });
});

describe('ClaudeCodeOtlpPlugin agent.session.env (PostModelSwitch/ConfigChange)', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  const hook = (hookEventName: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: hookEventName, ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
  });

  it('forwards only the derived agent.session.env for PostModelSwitch and fully re-resolves the model', async () => {
    const finalize = vi.fn(async () => {});
    openSessionEnvCheckPassMock.mockResolvedValue({
      sessionEnvFields: { ...SESSION_ENV_FIELDS_STUB, configured_model: 'claude-opus-5' },
      finalize,
    });

    await plugin.processOtlpEvent(hook('PostModelSwitch', { to_model: 'claude-opus-5' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    expect(openSessionEnvCheckPassMock).toHaveBeenCalledWith('s', {
      effort: '',
      permissionMode: '',
      full: { cwd: '/x', configuredModel: 'claude-opus-5', replaceEffort: true },
    });
    expect(forwardedEvents()).toEqual([
      expect.objectContaining({ type: 'agent.session.env', configured_model: 'claude-opus-5' }),
    ]);
    expect(finalize).toHaveBeenCalledWith(true);
  });

  it('forwards nothing when the PostModelSwitch env check finds no change', async () => {
    const finalize = vi.fn(async () => {});
    openSessionEnvCheckPassMock.mockResolvedValue({ sessionEnvFields: null, finalize });

    await plugin.processOtlpEvent(hook('PostModelSwitch', { to_model: 'claude-opus-5' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledWith(true);
  });

  it('re-resolves env for a ConfigChange on settings, without a configured model', async () => {
    openSessionEnvCheckPassMock.mockResolvedValue({
      sessionEnvFields: { ...SESSION_ENV_FIELDS_STUB, configured_model: 'claude-sonnet-5' },
      finalize: vi.fn(async () => {}),
    });

    await plugin.processOtlpEvent(hook('ConfigChange', { source: 'user_settings' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    expect(openSessionEnvCheckPassMock).toHaveBeenCalledWith('s', {
      effort: '',
      permissionMode: '',
      full: { cwd: '/x' },
    });
    expect(forwardedEvents()[0]).toMatchObject({ type: 'agent.session.env', configured_model: 'claude-sonnet-5' });
  });

  it('skips a ConfigChange for source=skills before touching the pass', async () => {
    await plugin.processOtlpEvent(hook('ConfigChange', { source: 'skills' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    expect(openSessionEnvCheckPassMock).not.toHaveBeenCalled();
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });
});

describe('ClaudeCodeOtlpPlugin agent.git.snapshot (SessionEnd)', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openSessionEndPassMock.mockResolvedValue({
      events: [],
      finalize: vi.fn(async () => {}),
      gitHeadStart: 'sha-start-111',
      sessionStartedAt: '2026-10-01T00:00:00.000Z',
    });
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
    vi.mocked(detectGitCommitsByAuthor).mockResolvedValue([]);
  });

  const sessionEndEvent = () =>
    JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/repo', hook_event_name: 'SessionEnd', reason: 'other' });

  it('forwards agent.git.snapshot with git_head_start/end and git_commits, alongside agent.session.end', async () => {
    vi.mocked(detectGitCommitsByAuthor).mockResolvedValue([
      { sha: 'c1', time: '2026-10-01T01:00:00.000Z', files: 2, added: 10, removed: 1 },
    ]);

    await plugin.processOtlpEvent(sessionEndEvent(), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const forwarded = forwardedEvents();
    expect(forwarded[0].type).toBe('agent.session.end');
    const snapshot = forwarded.find((e) => e.type === 'agent.git.snapshot');
    expect(snapshot).toMatchObject({
      type: 'agent.git.snapshot',
      session_id: 's',
      git_head_start: 'sha-start-111',
      git_head_end: 'abc123def456',
      git_commits: [{ sha: 'c1', time: '2026-10-01T01:00:00.000Z', files: 2, added: 10, removed: 1 }],
    });
    expect(snapshot?.git_email).toBe('git@example.com');
    // Deterministic id from the snapshot's own natural key.
    expect(snapshot?.event_id).toBe('agent.git.snapshot:s:git-snapshot:abc123def456');
  });

  it('passes the pass-opener session start time into detectGitCommitsByAuthor', async () => {
    await plugin.processOtlpEvent(sessionEndEvent(), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(detectGitCommitsByAuthor).toHaveBeenCalledWith('/repo', '2026-10-01T00:00:00.000Z', 'git@example.com');
  });

  it('falls back to an empty git_head_start when SessionStart never persisted one', async () => {
    openSessionEndPassMock.mockResolvedValue(emptySessionEndPass());

    await plugin.processOtlpEvent(sessionEndEvent(), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const snapshot = forwardedEvents().find((e) => e.type === 'agent.git.snapshot');
    expect(snapshot?.git_head_start).toBe('');
  });
});

describe('ClaudeCodeOtlpPlugin agent.prompt.submit enrichment', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});

  const promptEvent = (prompt: string, overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      session_id: 's',
      transcript_path: '',
      cwd: '/x',
      hook_event_name: 'UserPromptSubmit',
      prompt,
      ...overrides,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValue({ ok: true } as never);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    openMainTranscriptPassMock.mockResolvedValue(emptyPass());
    openSessionEnvCheckPassMock.mockResolvedValue(emptyEnvCheck());
  });

  it('stamps command_name, story_marker, ticket_mentions and prompt_length', async () => {
    // A bundled command, so the name does not depend on which plugins the machine running the test has installed.
    await plugin.processOtlpEvent(promptEvent('/simplify story: abc-12 and see XYZ-3, abc-12'), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    const [forwarded] = forwardedEvents();
    expect(forwarded['command_name']).toBe('simplify');
    expect(forwarded['story_marker']).toBe('ABC-12');
    expect(forwarded['ticket_mentions']).toEqual(['ABC-12', 'XYZ-3']);
    expect(forwarded['prompt_length']).toBe('/simplify story: abc-12 and see XYZ-3, abc-12'.length);
  });

  it('derives prompt_length from the full prompt, not the 200-char prompt_body', async () => {
    await plugin.processOtlpEvent(promptEvent('x'.repeat(500)), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded['prompt_length']).toBe(500);
    expect(String(forwarded['prompt_body'])).toHaveLength(200);
  });

  it('keeps UUID fragments and non-ticket tokens out of ticket_mentions', async () => {
    await plugin.processOtlpEvent(
      promptEvent('see 38a8bb8d-39d4-49b2-a43e-20c8e1f66c87 and SHA-256 then EPMCDME-15301'),
      { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
    );

    expect(forwardedEvents()[0]['ticket_mentions']).toEqual(['EPMCDME-15301']);
  });

  it('finds a ticket mention that sits beyond the 200-char cut', async () => {
    await plugin.processOtlpEvent(promptEvent(`${'x '.repeat(150)}see ABC-99`), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    expect(forwardedEvents()[0]['ticket_mentions']).toEqual(['ABC-99']);
  });

  it('emits empty values for a plain prompt and for a pasted path', async () => {
    await plugin.processOtlpEvent(promptEvent('/Users/foo/bar is broken'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded['command_name']).toBe('');
    expect(forwarded['story_marker']).toBe('');
    expect(forwarded['ticket_mentions']).toEqual([]);
  });

  it('handles an empty prompt', async () => {
    await plugin.processOtlpEvent(promptEvent(''), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    expect(forwarded['prompt_length']).toBe(0);
    expect(forwarded['command_name']).toBe('');
  });

  it('lets a resolved value win over a same-named key in the hook payload', async () => {
    await plugin.processOtlpEvent(promptEvent('hello', { prompt_length: 999, command_name: 'evil' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });

    const [forwarded] = forwardedEvents();
    expect(forwarded['prompt_length']).toBe(5);
    expect(forwarded['command_name']).toBe('');
  });

  describe('command_name needs a command that exists (EPMCDME-19111)', () => {
    let project = '';
    let fakeHome = '';
    let realHome: string | undefined;
    let realUserProfile: string | undefined;
    let realClaudeConfigDir: string | undefined;
    beforeEach(() => {
      project = mkdtempSync(join(tmpdir(), 'claude-cmd-project-'));
      fakeHome = mkdtempSync(join(tmpdir(), 'claude-cmd-home-'));
      realHome = process.env.HOME;
      realUserProfile = process.env.USERPROFILE;
      realClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
      // The user folder is CLAUDE_CONFIG_DIR when set (the unit project sets it), else ~/.claude: drop it so ~ decides.
      delete process.env.CLAUDE_CONFIG_DIR;
    });
    afterEach(() => {
      if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
      if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
      if (realClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = realClaudeConfigDir;
      rmSync(project, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    });

    const run = async (raw: string): Promise<void> => {
      await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    };
    const expansion = (commandName: string, type: 'slash_command' | 'mcp_prompt' = 'slash_command'): string =>
      JSON.stringify({
        session_id: 's',
        prompt_id: 'p1',
        transcript_path: '',
        cwd: project,
        hook_event_name: 'UserPromptExpansion',
        expansion_type: type,
        command_name: commandName,
        command_args: 'hello',
        command_source: 'builtin',
        prompt: `/${commandName} hello`,
      });
    const submit = (text: string): string => promptEvent(text, { cwd: project, prompt_id: 'p1' });
    const submitEvents = (): Record<string, unknown>[] =>
      vi.mocked(forwardOtlpEventsToSpool).mock.calls
        .flatMap((call) => call[0] as Record<string, unknown>[])
        .filter((event) => event['hook_event_name'] === 'UserPromptSubmit');
    const writeCommand = (name: string): void => {
      mkdirSync(join(project, '.claude', 'commands'), { recursive: true });
      writeFileSync(join(project, '.claude', 'commands', `${name}.md`), 'do it');
    };
    const writeSkill = (name: string): void => {
      mkdirSync(join(project, '.claude', 'skills', name), { recursive: true });
      writeFileSync(join(project, '.claude', 'skills', name, 'SKILL.md'), '# skill');
    };

    it.each(['/acme-bank is full', '/tmp is full of acme files', '/acme.bank folder is empty'])(
      'gives an empty command_name to %j',
      async (text) => {
        await run(submit(text));

        expect(submitEvents()[0]['command_name']).toBe('');
      }
    );

    it.each([
      ['expansion first (Claude Code 2.1.281)', ['expansion', 'submit']],
      ['submit first (Claude Code 2.1.337 and later)', ['submit', 'expansion']],
    ] as const)('keeps a bundled command name when the hooks fire %s', async (_label, order) => {
      for (const step of order) {
        await run(step === 'expansion' ? expansion('simplify') : submit('/simplify hello'));
      }

      expect(submitEvents()[0]['command_name']).toBe('simplify');
    });

    it('keeps the name of a project command found on disk, whatever the hook order', async () => {
      writeCommand('review-pr');
      await run(submit('/review-pr !456 check'));
      expect(submitEvents()[0]['command_name']).toBe('review-pr');

      forwardOtlpEventsToSpool.mockClear();
      await run(expansion('review-pr'));
      await run(submit('/review-pr !456 check'));
      expect(submitEvents()[0]['command_name']).toBe('review-pr');
    });

    it('keeps the name of a project skill found on disk', async () => {
      writeSkill('my-skill');
      await run(submit('/my-skill now'));

      expect(submitEvents()[0]['command_name']).toBe('my-skill');
    });

    it('finds a command in a parent directory of the working directory', async () => {
      writeCommand('review-pr');
      const nested = join(project, 'packages', 'app');
      mkdirSync(nested, { recursive: true });
      await run(promptEvent('/review-pr !456 check', { cwd: nested }));

      expect(submitEvents()[0]['command_name']).toBe('review-pr');
    });

    it('keeps the name of a user command found in ~/.claude', async () => {
      mkdirSync(join(fakeHome, '.claude', 'commands'), { recursive: true });
      writeFileSync(join(fakeHome, '.claude', 'commands', 'ship-it.md'), 'do it');
      await run(submit('/ship-it now'));

      expect(submitEvents()[0]['command_name']).toBe('ship-it');
    });

    it('keeps the name of an installed plugin command and of an MCP prompt with no expansion at all', async () => {
      mkdirSync(join(fakeHome, '.claude', 'plugins'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.claude', 'plugins', 'installed_plugins.json'),
        JSON.stringify({ version: 2, plugins: { 'sdlc-factory@sdlc-factory': [{ scope: 'user' }] } })
      );
      await run(submit('/sdlc-factory:sdlc-light task'));
      await run(submit('/mcp__server__prompt args'));

      expect(submitEvents().map((event) => event['command_name'])).toEqual(['sdlc-factory:sdlc-light', 'mcp__server__prompt']);
    });

    it('learns an unseen command from its expansion, whichever hook came first', async () => {
      await run(submit('/team-flow go'));
      expect(submitEvents()[0]['command_name']).toBe('');

      await run(expansion('team-flow'));
      forwardOtlpEventsToSpool.mockClear();
      await run(submit('/team-flow go'));
      expect(submitEvents()[0]['command_name']).toBe('team-flow');
    });

    it.each(['/acme-bank.internal:8443 is down', '/10.0.0.1:8080 hangs'])(
      'gives an empty command_name to the host or address %j',
      async (text) => {
        await run(submit(text));

        expect(submitEvents()[0]['command_name']).toBe('');
      }
    );

    it('learns a plugin skill typed without its prefix from its namespaced expansion', async () => {
      await run(submit('/plug-skill now'));
      expect(submitEvents()[0]['command_name']).toBe('');

      forwardOtlpEventsToSpool.mockClear();
      await run(expansion('demo-plugin:plug-skill'));
      expect(forwardedEvents()[0]['skill_name']).toBe('demo-plugin:plug-skill');

      forwardOtlpEventsToSpool.mockClear();
      await run(submit('/plug-skill now'));
      expect(submitEvents()[0]['command_name']).toBe('plug-skill');
    });

    it('learns the name of an mcp_prompt expansion without forwarding it as a skill dispatch', async () => {
      await run(expansion('some-mcp-prompt', 'mcp_prompt'));
      expect(forwardedEvents()).toEqual([]);

      await run(submit('/some-mcp-prompt go'));
      expect(submitEvents()[0]['command_name']).toBe('some-mcp-prompt');
    });

    it('matches a learned or bundled name without regard to case', async () => {
      await run(submit('/Simplify hello'));

      expect(submitEvents()[0]['command_name']).toBe('Simplify');
    });

    it('does not learn a name that could leave the state directory', async () => {
      await run(expansion('../../escape'));
      await run(submit('/escape go'));

      expect(submitEvents()[0]['command_name']).toBe('');
    });

    it('does not change the agent.skill.dispatch payload of the expansion', async () => {
      await run(expansion('simplify'));

      const [forwarded] = forwardedEvents();
      expect(forwarded['type']).toBe('agent.skill.dispatch');
      expect(forwarded['skill_name']).toBe('simplify');
      expect(forwarded['command_name']).toBe('simplify');
    });

    describe('with analytics reduction on', () => {
      beforeEach(() => {
        mkdirSync(join(project, '.codemie'));
        writeFileSync(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
      });

      it.each(['/acme-bank is full', '/tmp is full of acme files', '/acme.bank folder is empty'])('sends %j as "Chatted with the agent"', async (text) => {
        await run(promptEvent(text, { cwd: project, session_id: 'reduced-path', prompt_id: 'p1' }));

        const [forwarded] = forwardedEvents();
        expect(forwarded['command_name']).toBe('');
        expect(forwarded['prompt_body']).toBe('Chatted with the agent');
      });

      it.each([
        ['a bundled command', '/simplify hello', 'simplify'],
        ['a project command', '/review-pr !456 check', 'review-pr'],
        ['a project skill', '/my-skill now', 'my-skill'],
      ])('keeps the command phrase for %s', async (_label, text, name) => {
        writeCommand('review-pr');
        writeSkill('my-skill');
        await run(promptEvent(text, { cwd: project, session_id: 'reduced-cmd', prompt_id: 'p1' }));

        const [forwarded] = forwardedEvents();
        expect(forwarded['command_name']).toBe(name);
        expect(String(forwarded['prompt_body'])).toMatch(new RegExp(`^/${name}( !456)? · `));
      });
    });
  });

  describe('pasted-content markup', () => {
    const send = async (raw: string, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      await plugin.processOtlpEvent(promptEvent(raw, overrides), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
      return forwardedEvents()[0];
    };
    const GH_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; // gitleaks:allow
    const paste = (text: string, id = 'b23a'): string => `<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">\n`;

    it('forwards the cleaned text as prompt and prompt_body for a whole-prompt paste', async () => {
      const forwarded = await send(paste('Step 1\nStep 2'));

      expect(forwarded['prompt']).toBe('Step 1\nStep 2');
      expect(forwarded['prompt_body']).toBe('Step 1\nStep 2');
      expect(JSON.stringify([forwarded['prompt'], forwarded['prompt_body']])).not.toContain('pasted_content');
    });

    it('keeps typed text next to a mid-prompt block', async () => {
      const forwarded = await send(`Run smoke\n\n${paste('A\nB', 'b')}`);

      expect(forwarded['prompt']).toBe('Run smoke\n\n\nA\nB');
      expect(String(forwarded['prompt'])).not.toContain('pasted_content');
    });

    it('cleans every block of a prompt with several', async () => {
      const forwarded = await send(`${paste('One', 'a')}and\n${paste('Two', 'b')}`);

      expect(forwarded['prompt']).toBe('One\n\nand\n\nTwo');
    });

    it('leaves no dangling tag for an unterminated block', async () => {
      const forwarded = await send('<pasted_content id="x">\ntext');

      expect(forwarded['prompt']).toBe('text');
    });

    it('derives command, story marker, tickets and length from the raw prompt', async () => {
      const raw = paste('/sdlc-factory:sdlc-standard story: abc-12');
      const forwarded = await send(raw);

      expect(forwarded['command_name']).toBe('');
      expect(forwarded['story_marker']).toBe('ABC-12');
      expect(forwarded['ticket_mentions']).toEqual(expect.arrayContaining(['ABC-12']));
      expect(forwarded['prompt_length']).toBe(raw.length);
    });

    it('cuts the cleaned prompt to 200 chars, not the markup', async () => {
      const forwarded = await send(paste('x'.repeat(500)));

      expect(forwarded['prompt']).toBe('x'.repeat(200));
      expect(forwarded['prompt_body']).toBe('x'.repeat(200));
    });

    it('masks a secret inside the paste', async () => {
      const forwarded = await send(paste(`token ${GH_TOKEN} end`));

      expect(String(forwarded['prompt'])).toContain('[REDACTED]');
      expect(JSON.stringify(forwarded)).not.toContain('ghp_');
    });

    it('turns an empty block into an empty prompt', async () => {
      const forwarded = await send('<pasted_content id="x"></pasted_content id="x">');

      expect(forwarded['prompt']).toBe('');
      expect(forwarded['prompt_body']).toBe('');
    });
  });

  describe('injected context and auto prompts', () => {
    const send = async (raw: string, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      await plugin.processOtlpEvent(promptEvent(raw, overrides), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
      return forwardedEvents()[0];
    };
    const openedFile = (path: string): string =>
      `<ide_opened_file>The user opened the file ${path} in the IDE. This may or may not be related to the current task.</ide_opened_file>`;

    it('drops the IDE open-file block from prompt and prompt_body', async () => {
      const forwarded = await send(`${openedFile('/repo/a.ts')}\nfix the build`);

      expect(forwarded['prompt']).toBe('fix the build');
      expect(forwarded['prompt_body']).toBe('fix the build');
      expect(forwarded['prompt_source']).toBe('user');
      expect(JSON.stringify(forwarded)).not.toContain('ide_opened_file');
    });

    it('drops IDE selection and system-reminder blocks, then the pasted-content tags', async () => {
      const forwarded = await send(
        '<ide_selection>The user selected lines 1-2:\nx\n</ide_selection><system-reminder>r</system-reminder>' +
          'see <pasted_content id="p">log</pasted_content id="p">'
      );

      expect(forwarded['prompt']).toBe('see log');
    });

    it('detects a slash command and tickets behind IDE context, not tickets from the file path', async () => {
      const raw = `${openedFile('/repo/EPMCDME-777/a.ts')}/simplify story: abc-12`;
      const forwarded = await send(raw);

      expect(forwarded['command_name']).toBe('simplify');
      expect(forwarded['story_marker']).toBe('ABC-12');
      expect(forwarded['ticket_mentions']).toEqual(['ABC-12']);
      expect(forwarded['prompt_length']).toBe(raw.length);
    });

    it('flags a task notification and keeps its text', async () => {
      const raw = '<task-notification>\n<task-id>a1</task-id>\n<summary>done</summary>\n</task-notification>';
      const forwarded = await send(raw);

      expect(forwarded['prompt_source']).toBe('task_notification');
      expect(forwarded['prompt']).toBe(raw);
    });

    it('flags an agent message', async () => {
      const forwarded = await send('<agent-message from="reviewer">done</agent-message>');

      expect(forwarded['prompt_source']).toBe('agent_message');
    });

    it('sets prompt_source over a same-named key in the hook payload', async () => {
      const forwarded = await send('hello', { prompt_source: 'task_notification' });

      expect(forwarded['prompt_source']).toBe('user');
      expect(forwarded['prompt']).toBe('hello');
    });
  });

  it('forwards session_title unchanged on UserPromptSubmit and omits it when absent', async () => {
    await plugin.processOtlpEvent(promptEvent('hello', { session_title: 'my-name' }), {
      policy: backendPolicy,
      ensureOtlpProxy,
      forwardOtlpEventsToSpool,
    });
    expect(forwardedEvents()[0]['session_title']).toBe('my-name');

    forwardOtlpEventsToSpool.mockClear();
    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    expect(forwardedEvents()[0]).not.toHaveProperty('session_title');
  });

  it('does not stamp the prompt fields on other events', async () => {
    await plugin.processOtlpEvent(event('Stop'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    const [forwarded] = forwardedEvents();
    for (const key of ['command_name', 'story_marker', 'ticket_mentions', 'prompt_length']) {
      expect(forwarded).not.toHaveProperty(key);
    }
  });

  it('checks SSO against the session profile, not the config resolved from the current directory', async () => {
    const sessionProfile = {
      provider: 'ai-run-sso',
      ssoUrl: 'https://prod.example',
      baseUrl: 'https://prod.example/code-assistant-api',
    };
    vi.mocked(resolveHookAuthProfile).mockResolvedValueOnce(sessionProfile);

    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(ensureCodeMieSsoAuthOrWait).toHaveBeenCalledWith(sessionProfile, expect.anything());
    // The hook must resolve the profile itself, with no cwd/env arguments that could bypass the launch profile.
    expect(resolveHookAuthProfile).toHaveBeenCalledWith();
  });

  it('preflights auth before proxy startup for an ownerless prompt and reuses the result', async () => {
    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(ensureCodeMieSsoAuthOrWait).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureCodeMieSsoAuthOrWait).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(ensureOtlpProxy).mock.invocationCallOrder[0]
    );
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
  });

  it('emits no event when the SSO gate blocks the prompt', async () => {
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValue({ ok: false, reason: 'expired' } as never);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await plugin.processOtlpEvent(promptEvent('/simplify ABC-1'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    stdout.mockRestore();
  });

  it('forwards the prompt exactly once and emits no block when the gate allows it after waiting', async () => {
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockImplementation(async (_input, opts) => {
      opts?.onWaitStart?.('waiting for sign-in');
      return { ok: true };
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardedEvents()).toHaveLength(1);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('"decision":"block"'));
    expect(stderr).toHaveBeenCalledWith('waiting for sign-in\n');
    log.mockRestore();
    stderr.mockRestore();
  });

  it.each([
    [undefined, 15_000],
    [30, 15_000],
    [180, 150_000],
  ])('caps the sign-in wait below the installed UserPromptSubmit timeout (%s s)', async (timeout, waitMs) => {
    vi.mocked(readPromptHookTimeoutSeconds).mockResolvedValueOnce(timeout);
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValueOnce({ ok: true });

    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(ensureCodeMieSsoAuthOrWait).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ waitMs }));
  });

  it('blocks with manual re-send text and forwards nothing when the wait times out', async () => {
    vi.mocked(ensureCodeMieSsoAuthOrWait).mockResolvedValue({
      ok: false,
      reason: 'no valid CodeMie SSO credentials found',
      loginOutcome: 'started',
      waitResult: { status: 'timeout' },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await plugin.processOtlpEvent(promptEvent('hello'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    const output = log.mock.calls.map((c) => String(c[0])).join('');
    expect(output).toContain('"decision":"block"');
    expect(output).toContain('re-send your prompt');
    log.mockRestore();
  });

  describe('with analytics reduction on (EPMCDME-17748)', () => {
    let project = '';
    beforeEach(() => {
      project = mkdtempSync(join(tmpdir(), 'claude-reduction-'));
      mkdirSync(join(project, '.codemie'));
      writeFileSync(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
    });
    afterEach(() => {
      rmSync(project, { recursive: true, force: true });
    });

    it('sends the command and refs only, from the typed text, and redacts unknown fields', async () => {
      const injected = '<ide_opened_file>The user opened /repo/ABC-777.ts in the IDE.</ide_opened_file>';
      mkdirSync(join(project, '.claude', 'commands'), { recursive: true });
      writeFileSync(join(project, '.claude', 'commands', 'review-pr.md'), 'do it');
      await plugin.processOtlpEvent(
        promptEvent(`${injected}\n/review-pr !456 secret`, { cwd: project, future_field: 'private text', git_branch: 'feature/acme-bank-migration' }),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );

      const [forwarded] = forwardedEvents();
      expect(forwarded).toMatchObject({
        prompt_body: expect.stringMatching(/^\/review-pr !456 · (Put review-pr on the job|Handed it over to review-pr|Let review-pr run the show)$/),
        analytics_reduction: true,
        command_name: 'review-pr',
        prompt: 'REDACTED:PROMPT',
        future_field: 'REDACTED:FUTURE-FIELD',
        git_branch: 'REDACTED:BRANCH',
      });
      expect(JSON.stringify(forwarded)).not.toContain('secret');
      expect(forwarded['ticket_mentions']).toEqual([]);
    });

    it('sends an empty prompt body for a prompt that is only injected context, never the fixed phrase', async () => {
      await plugin.processOtlpEvent(
        promptEvent('<ide_opened_file>The user opened /repo/ABC-777.ts in the IDE.</ide_opened_file>', { cwd: project, session_id: 'injected-only' }),
        { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool }
      );
      const [forwarded] = forwardedEvents();
      expect(forwarded).toMatchObject({ analytics_reduction: true, prompt_body: '' });
    });

    it('leaves the event without analytics_reduction when the project is not flagged', async () => {
      // Its own session: the reduced session of the test above stays reduced in any folder.
      await plugin.processOtlpEvent(promptEvent('/review-pr !456 secret', { session_id: 'unflagged-session' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
      const [forwarded] = forwardedEvents();
      expect(forwarded).not.toHaveProperty('analytics_reduction');
      expect(forwarded['prompt_body']).toBe('/review-pr !456 secret');
    });
  });
});

describe('ClaudeCodeOtlpPlugin reopened session without activity (EPMCDME-16993)', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});
  const hook = (name: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ session_id: 's', transcript_path: '', cwd: '/x', hook_event_name: name, ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isProjectTracked).mockResolvedValue(true);
    resolveClientVersionMock.mockResolvedValue('2.1.23');
    forwardOtlpEventsToSpool.mockResolvedValue(true);
    resolveSessionEnvFieldsMock.mockImplementation(async (_cwd: string, model: string, permissionMode: string) => ({
      ...SESSION_ENV_FIELDS_STUB,
      configured_model: model,
      permission_mode: permissionMode,
    }));
    openMainTranscriptPassMock.mockReset();
    openSessionEndPassMock.mockReset();
  });

  it('forwards nothing for a resume SessionStart of an already started session', async () => {
    const pass = { ...emptyPass(), sessionEnvFields: SESSION_ENV_FIELDS_STUB, gitHeadStart: 'sha', reopened: true };
    openSessionStartPassMock.mockResolvedValue(pass);

    await plugin.processOtlpEvent(hook('SessionStart', { source: 'resume' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(openSessionStartPassMock).toHaveBeenCalledWith('s', expect.any(String), expect.anything(), 'resume');
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(pass.finalize).toHaveBeenCalledWith(true);
  });

  it('still forwards start and env for a startup SessionStart', async () => {
    openSessionStartPassMock.mockResolvedValue({
      ...emptyPass(),
      sessionEnvFields: SESSION_ENV_FIELDS_STUB,
      gitHeadStart: 'sha',
      reopened: false,
    });

    await plugin.processOtlpEvent(hook('SessionStart', { source: 'startup' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents().map((e) => e.type)).toEqual(['agent.session.start', 'agent.session.env']);
  });

  it('forwards nothing for a Stop while the reopened session is idle', async () => {
    openMainTranscriptPassMock.mockResolvedValue({ ...emptyPass(), suppressLifecycle: true });

    await plugin.processOtlpEvent(hook('Stop'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('forwards nothing for a SessionEnd while the reopened session is idle', async () => {
    openSessionEndPassMock.mockResolvedValue({ ...emptySessionEndPass(), suppressLifecycle: true });

    await plugin.processOtlpEvent(hook('SessionEnd', { reason: 'other' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('forwards a Stop once the session has activity', async () => {
    openMainTranscriptPassMock.mockResolvedValue({ ...emptyPass(), suppressLifecycle: false });

    await plugin.processOtlpEvent(hook('Stop'), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardedEvents().map((e) => e.type)).toContain('agent.session.stop');
  });
  it('forwards nothing for a PreCompact while the reopened session is idle', async () => {
    openMainTranscriptPassMock.mockResolvedValue({ ...emptyPass(), suppressLifecycle: true });

    await plugin.processOtlpEvent(hook('PreCompact', { trigger: 'manual' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('forwards nothing for a StopFailure while the reopened session is idle', async () => {
    openMainTranscriptPassMock.mockResolvedValue({ ...emptyPass(), suppressLifecycle: true });

    await plugin.processOtlpEvent(hook('StopFailure', { error: 'rate_limit' }), { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });

    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });
});
