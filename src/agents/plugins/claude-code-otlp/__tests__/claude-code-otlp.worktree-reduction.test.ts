/**
 * A prompt sent from a linked git worktree is reduced when the project setting "reduction on for this project only"
 * lives in the main checkout's git-ignored `.codemie/codemie-cli.config.json`. Real git repositories and worktrees in
 * a temp dir, the real Claude Code hook adapter and the real reduction reader; only the surroundings of the hook
 * (login, proxy, transcript, evidence) are stubbed.
 * @group unit
 */
// @case worktree-prompt-reduction_TC_001
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendPolicy } from '@/agents/core/collection-policy.js';

const backendPolicy = new BackendPolicy();

vi.mock('../claude-code-otlp.allowlist.js', () => ({
  readAllowlistState: vi.fn(async () => ({ kind: 'valid', paths: [] })),
  isProjectTracked: vi.fn(async () => true),
  readPromptHookTimeoutSeconds: vi.fn(async () => undefined),
}));
vi.mock('../claude-code-otlp.preferences.js', () => ({
  readClaudeAnalyticsPreferences: vi.fn(async () => ({
    kind: 'ok' as const,
    value: { version: 1 as const, enabled: true, excludedProjects: [] },
  })),
  isProjectExcluded: vi.fn(async () => false),
}));
vi.mock('@/providers/plugins/sso/sso.auth-gate.js', () => ({
  ensureCodeMieSsoAuthOrWait: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/agents/core/hook-auth-profile.js', () => ({ resolveHookAuthProfile: vi.fn(async () => ({})) }));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: vi.fn(async () => null) }));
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
vi.mock('../client-version-cache.js', () => ({ resolveClientVersion: vi.fn(async () => '2.1.23') }));
vi.mock('../transcript/orchestrator.js', () => ({
  openMainTranscriptPass: vi.fn(),
  openPostCompactPass: vi.fn(),
  openSessionStartPass: vi.fn(),
  isSessionReopenedIdle: vi.fn(async () => false),
  markReopenedActive: vi.fn(async () => undefined),
  openSessionEnvCheckPass: vi.fn(),
  openSubagentPass: vi.fn(),
  openSessionEndPass: vi.fn(),
  buildSessionEnvEvent: (sessionId: string, fields: Record<string, unknown>) => ({
    type: 'agent.session.env',
    session_id: sessionId,
    ...fields,
  }),
}));
vi.mock('../transcript/subagent-usage.js', () => ({
  readSubagentMeta: vi.fn(async () => ({})),
  readForkedSkillMarker: vi.fn(async () => ({})),
  resolveSubagentSkill: vi.fn(async () => ({ skillName: '', pending: false })),
  subagentFilePath: vi.fn((transcriptPath: string, agentId: string) => `${transcriptPath}:${agentId}`),
}));

// Deferred past the mocks above (ESM import hoisting).
const { ClaudeCodeOtlpPlugin } = await import('../claude-code-otlp.plugin.js');

type HookInput = { cwd: string; session_id: string; hook_event_name: string; prompt?: string };
const proto = ClaudeCodeOtlpPlugin.prototype as unknown as { extractHookContext: (input: HookInput) => object };
const realExtractHookContext = proto.extractHookContext;

const FULL_PROMPT = 'please summarise the quarterly numbers for the acme bank migration plan';
const REDUCED_PROMPT = 'Chatted with the agent';

/** Runs git without the caller's `GIT_*` variables, with a fixed identity and no global config. */
function git(cwd: string, ...args: string[]): void {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('prompt reduction of a Claude Code prompt sent from a linked git worktree', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  const ensureOtlpProxy = vi.fn(async () => {});
  const forwardOtlpEventsToSpool = vi.fn(async (_events: Record<string, unknown>[], _agentName: string) => true);

  let base = '';
  let main = '';
  let sessionCounter = 0;
  let priorHome: string | undefined;
  let priorProjectDir: string | undefined;

  /** Sends one prompt from `cwd` as its own session and returns the `prompt_body` the hook forwards. */
  async function sendPrompt(cwd: string): Promise<unknown> {
    forwardOtlpEventsToSpool.mockClear();
    const raw = JSON.stringify({
      session_id: `worktree-reduction-${++sessionCounter}`,
      prompt_id: 'p1',
      transcript_path: '',
      cwd,
      hook_event_name: 'UserPromptSubmit',
      prompt: FULL_PROMPT,
    });
    await plugin.processOtlpEvent(raw, { policy: backendPolicy, ensureOtlpProxy, forwardOtlpEventsToSpool });
    const submitted = forwardOtlpEventsToSpool.mock.calls
      .flatMap((call) => call[0])
      .filter((event) => event['hook_event_name'] === 'UserPromptSubmit');
    expect(submitted).toHaveLength(1);
    return submitted[0]['prompt_body'];
  }

  beforeEach(() => {
    // The unit project points CODEMIE_HOME at a temporary folder, so the global setting is off here.
    priorHome = process.env.CODEMIE_HOME;
    priorProjectDir = process.env.CLAUDE_PROJECT_DIR;
    delete process.env.CLAUDE_PROJECT_DIR;
    // Event derivation is under test, not evidence stamping (same stub as the plugin's own test file).
    proto.extractHookContext = (input) => ({
      cwd: input.cwd,
      sessionId: input.session_id,
      prompt: input.hook_event_name === 'UserPromptSubmit' ? input.prompt : undefined,
    });

    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'codemie-wt-reduction-')));
    main = path.join(base, 'repo');
    mkdirSync(main);
    git(main, 'init', '-b', 'main');
    writeFileSync(path.join(main, 'README.md'), 'repo\n');
    writeFileSync(path.join(main, '.gitignore'), '.codemie/\n');
    git(main, 'add', '.');
    git(main, 'commit', '-m', 'init');
    // "On for this project only", saved in the main checkout: git-ignored, so no worktree ever receives a copy.
    mkdirSync(path.join(main, '.codemie'));
    writeFileSync(
      path.join(main, '.codemie', 'codemie-cli.config.json'),
      JSON.stringify({ analytics: { promptReduction: true } })
    );
  });

  afterEach(() => {
    proto.extractHookContext = realExtractHookContext;
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    if (priorProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = priorProjectDir;
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    ['inside the repository (.claude/worktrees/feat)', '.claude/worktrees/feat', 'feat'],
    ['beside the repository (../repo-sibling)', '../repo-sibling', 'sib'],
  ])('reduces the prompt from a worktree %s', async (_label, worktreePath, branch) => {
    git(main, 'worktree', 'add', worktreePath, '-b', branch);
    const worktree = path.resolve(main, worktreePath);

    // The worktree really has no copy of the ignored setting.
    expect(existsSync(path.join(worktree, '.codemie'))).toBe(false);

    expect(await sendPrompt(main)).toBe(REDUCED_PROMPT); // repro:precondition
    expect(await sendPrompt(worktree)).toBe(REDUCED_PROMPT); // repro:symptom
  });
});
