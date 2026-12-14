/**
 * EPMCDME-16908: managed `codemie-claude` and native Claude Code with CodeMie hooks must select the
 * same CodeMie project from the repo root and from a subfolder. Real config files and real resolvers;
 * only the agent process (adapter.run), provider auth and the cwd are stubbed.
 * Managed consumer: the CODEMIE_PROJECT the launcher gives the agent (session/headers source).
 * Native consumer: resolveSessionProject(), which stamps the session record and events.
 */

import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const backendPolicy = new BackendPolicy();
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter } from '../types.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import '../../../providers/index.js';
import { findNearestConfigDir, resolveProjectAtCwd, resolveAnalyticsProject } from '../event-fields/identity-fields.js';
import { ConfigLoader } from '../../../utils/config.js';
import { ClaudeCodeOtlpPlugin } from '../../plugins/claude-code-otlp/claude-code-otlp.plugin.js';
import { CopilotCliOtlpPlugin } from '../../plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.js';

// The real pin dir is resolved at import time under ~/.codemie; keep its first-write-wins semantics in memory.
const pins = vi.hoisted(() => new Map<string, string>());
vi.mock('../session-project-pin.js', () => ({
  readPinnedProjectName: async (id: string) => (pins.has(id) ? { project: pins.get(id)! } : undefined),
  pinProjectName: async (id: string, project: string) => ({ project: project ? (pins.get(id) ?? pins.set(id, project).get(id)!) : project }),
}));
// These cases cover the env → cwd fallback: the proxy has no target profile (no daemon state, no connection record), so no analytics project.
vi.mock('../../../cli/commands/proxy/cold-start-target.js', () => ({ coldStartTarget: async () => undefined }));
// The session-proxy cases prove no daemon state is read: `readState` throws there; elsewhere it is the real one.
const daemonState = vi.hoisted(() => ({ throwOnRead: false, refusedReads: 0 }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/proxy/daemon-manager.js')>();
  return {
    ...actual,
    readState: async (...args: Parameters<typeof actual.readState>) => {
      if (daemonState.throwOnRead) daemonState.refusedReads++;
      if (daemonState.throwOnRead) throw new Error('daemon state must not be read for a session-proxy session');
      return actual.readState(...args);
    },
  };
});

/** The session project as the hook resolves it (pin → proxy → env/cwd). */
async function resolveSessionProject(cwd: string, sessionId: string, policy?: { configuredWins?: boolean; walkFromCwd?: boolean }): Promise<string> {
  return (await resolveAnalyticsProject(cwd, sessionId, policy)).project;
}

// Every case but the real-gate one (CR-008) tracks; that one runs the real gate against the temp home.
const copilotGate = vi.hoisted(() => ({ real: false }));
vi.mock('../copilot-analytics-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../copilot-analytics-gate.js')>();
  return {
    ...actual,
    evaluateCopilotAnalyticsGate: async (...args: Parameters<typeof actual.evaluateCopilotAnalyticsGate>) =>
      copilotGate.real ? actual.evaluateCopilotAnalyticsGate(...args) : { tracked: true },
  };
});

let tmp: string;
let repo: string;
let sub: string;

const sso = (project?: string | null) => ({
  provider: 'ai-run-sso', authMethod: 'sso', model: 'm', baseUrl: 'https://g.example.com/code-assistant-api',
  ...(project === undefined ? {} : { codeMieProject: project }),
});

async function writeGlobal(profiles: Record<string, unknown>, activeProfile: string, workspace?: unknown): Promise<void> {
  await fs.writeFile(
    path.join(tmp, 'home', 'codemie-cli.config.json'),
    JSON.stringify({ version: 2, activeProfile, profiles, ...(workspace ? { workspace } : {}) })
  );
}

async function writeLocal(config: unknown): Promise<void> {
  await fs.writeFile(path.join(repo, '.codemie', 'codemie-cli.config.json'), JSON.stringify(config));
}

function adapter(run: AgentAdapter['run'], name = 'claude'): AgentAdapter {
  return {
    name, displayName: 'Claude Code', description: 'parity test adapter',
    metadata: { name: 'claude', displayName: 'Claude Code', description: 'parity test adapter', npmPackage: null, cliCommand: 'claude', envMapping: {}, supportedProviders: [] },
    install: async () => {}, uninstall: async () => {}, isInstalled: async () => true,
    run, getVersion: async () => null, getMetricsConfig: () => undefined,
  };
}

/** The project a managed launch hands the agent: its exported value, else the shell value it inherits. */
async function managedProject(cwd: string, options: Record<string, unknown> = {}, agent = 'claude'): Promise<string> {
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const run = vi.fn().mockResolvedValue(undefined);
  const cli = new AgentCLI(adapter(run, agent)) as unknown as { handleRun: (a: string[], o: Record<string, unknown>) => Promise<void> };
  await cli.handleRun([], { task: 'x', ...options });
  const env = run.mock.calls[0][1] as Record<string, string>;
  return env.CODEMIE_PROJECT ?? process.env.CODEMIE_PROJECT ?? '';
}

/** The project a native hook stamps for a session whose Claude Code was started in `cwd`. */
async function nativeProject(cwd: string): Promise<string> {
  vi.stubEnv('CLAUDE_PROJECT_DIR', cwd);
  return resolveSessionProject(cwd, 'native-session', { configuredWins: true });
}

describe('managed and native Claude pick the same CodeMie project (EPMCDME-16908)', () => {
  let envBefore: NodeJS.ProcessEnv;

  beforeEach(async () => {
    envBefore = { ...process.env };
    pins.clear();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codemie-parity-'));
    repo = path.join(tmp, 'repo');
    sub = path.join(repo, 'sub');
    await fs.mkdir(path.join(tmp, 'home'), { recursive: true });
    await fs.mkdir(path.join(repo, '.codemie'), { recursive: true });
    await fs.mkdir(sub, { recursive: true });
    await fs.mkdir(path.join(repo, '.git'), { recursive: true }); // the config walk stops at the Git worktree root
    vi.stubEnv('CODEMIE_HOME', path.join(tmp, 'home'));
    vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue(null as never);
    for (const key of [
      'CODEMIE_SESSION_ID', 'CODEMIE_PROJECT', 'CODEMIE_PROFILE_NAME', 'CODEMIE_PROJECT_BINDING', 'CLAUDE_PROJECT_DIR',
      'CODEMIE_PROVIDER', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_MODEL', 'CODEMIE_TIMEOUT', 'CODEMIE_URL', 'CODEMIE_AUTH_METHOD',
      'CODEMIE_INTEGRATION_ID', 'CODEMIE_INTEGRATION_ALIAS',
    ]) {
      vi.stubEnv(key, '');
      delete process.env[key];
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
    Object.assign(process.env, envBefore);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe('local activeProfile pointing to a global profile', () => {
    beforeEach(async () => {
      await writeGlobal({ g: sso('g-project'), x: sso('x-project') }, 'x');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
    });

    it.each([['repo root', () => repo], ['subfolder', () => sub]])('from the %s', async (_name, dir) => {
      expect(await managedProject(dir())).toBe('g-project');
      expect(await nativeProject(dir())).toBe('g-project');
    });

    it('explicit --profile still wins over the local activeProfile', async () => {
      expect(await managedProject(sub, { profile: 'x' })).toBe('x-project');
    });

    it('a shell CODEMIE_PROJECT does not override the configured project in either mode (repo root, isolates the shell policy)', async () => {
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await managedProject(repo)).toBe('g-project');
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await nativeProject(repo)).toBe('g-project');
    });
  });

  describe('repo-owned profile with a workspace project', () => {
    beforeEach(async () => {
      await writeGlobal({ x: sso('x-project') }, 'x');
      await writeLocal({
        version: 2, activeProfile: 'team',
        profiles: { team: { name: 'team', ...sso() } },
        workspace: { codeMieProject: 'repo-project', codeMieUrl: 'https://g.example.com' },
      });
    });

    it.each([['repo root', () => repo], ['subfolder', () => sub]])('from the %s', async (_name, dir) => {
      expect(await managedProject(dir())).toBe('repo-project');
      expect(await nativeProject(dir())).toBe('repo-project');
    });
  });

  describe('local config without profile data', () => {
    it('uses the global active profile project in both modes', async () => {
      await writeGlobal({ x: sso('x-project') }, 'x');
      await writeLocal({ version: 2, activeProfile: 'x', profiles: {} });
      expect(await managedProject(sub)).toBe('x-project');
      expect(await nativeProject(sub)).toBe('x-project');
    });
  });

  describe('unknown profile identity fails closed under configured-wins', () => {
    beforeEach(async () => {
      await writeGlobal({ l: { provider: 'litellm', model: 'm', baseUrl: 'https://l.example.com', apiKey: 'k' } }, 'l');
      await writeLocal({ version: 2, activeProfile: 'l', profiles: {} });
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
    });

    it('a confirmed profile without a project still falls back to the shell value', async () => {
      expect(await nativeProject(sub)).toBe('shell-project');
      expect(await resolveProjectAtCwd(sub, undefined, { configuredWins: true })).toBe('shell-project');
    });

    it('a malformed local config (read as empty by the loader) does not let the shell project through', async () => {
      await fs.writeFile(path.join(repo, '.codemie', 'codemie-cli.config.json'), '{ not json');
      expect(await nativeProject(sub)).toBe('');
      expect(await resolveProjectAtCwd(sub, undefined, { configuredWins: true })).toBe('');
    });

    it('a malformed global config does not let it through either', async () => {
      await fs.writeFile(path.join(tmp, 'home', 'codemie-cli.config.json'), '[1');
      expect(await nativeProject(sub)).toBe('');
    });

    it.each([[undefined], ['bogus']])('an unrecognized identity state (%s) does not let it through', async (state) => {
      vi.spyOn(ConfigLoader, 'resolveProfileIdentity').mockResolvedValue({ state } as never);
      expect(await nativeProject(sub)).toBe('');
    });

    it('a local config that is JSON but not a v2 config fails closed through the loader', async () => {
      await fs.writeFile(path.join(repo, '.codemie', 'codemie-cli.config.json'), '{"foo":1}');
      expect(await nativeProject(sub)).toBe('');
    });

    it('a failed identity lookup does not let it through', async () => {
      vi.spyOn(ConfigLoader, 'resolveProfileIdentity').mockRejectedValue(new Error('boom'));
      expect(await nativeProject(sub)).toBe('');
    });

    it('a failed hook config load does not let it through', async () => {
      vi.spyOn(ConfigLoader, 'getActiveProfileName').mockRejectedValue(new Error('boom'));
      expect(await nativeProject(sub)).toBe('');
    });

    it('without the policy the plain "shell wins" behavior is unchanged even for a malformed config', async () => {
      await fs.writeFile(path.join(repo, '.codemie', 'codemie-cli.config.json'), '{ not json');
      vi.stubEnv('CLAUDE_PROJECT_DIR', sub);
      expect(await resolveSessionProject(sub, 'plain-bad')).toBe('shell-project');
    });
  });

  describe('profile without a project', () => {
    it('a shell CODEMIE_PROJECT is the fallback in both modes', async () => {
      await writeGlobal({ l: { provider: 'litellm', model: 'm', baseUrl: 'https://l.example.com', apiKey: 'k' } }, 'l');
      await writeLocal({ version: 2, activeProfile: 'l', profiles: {} });
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await managedProject(sub)).toBe('shell-project');
      expect(await nativeProject(sub)).toBe('shell-project');
    });

    it('a profile that is off CodeMie never inherits a shell project in either mode', async () => {
      await writeGlobal({ off: sso(null) }, 'off');
      await writeLocal({ version: 2, activeProfile: 'off', profiles: {} });
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await managedProject(sub)).toBe('');
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await nativeProject(sub)).toBe('');
    });
  });
  describe('sibling behavior stays unchanged', () => {
    beforeEach(async () => {
      await writeGlobal({ g: { ...sso('g-project'), model: 'gpt-5' }, x: { ...sso('x-project'), model: 'gpt-5' } }, 'x');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
    });

    it.each([
      ['claude', 'claude-sonnet-4'], ['claude-acp', 'claude-sonnet-4'], ['codex', 'gpt-5'], ['gemini', 'gemini-2.5-pro'], ['copilot-cli', 'gpt-5'],
    ])('the %s managed launcher also reads the repo .codemie from a subfolder', async (agent, model) => {
      await writeGlobal({ g: { ...sso('g-project'), model }, x: { ...sso('x-project'), model } }, 'x');
      expect(await managedProject(sub, {}, agent)).toBe('g-project');
      expect(await managedProject(repo, {}, agent)).toBe('g-project');
    });

    it('a hook without the Claude policy keeps "shell CODEMIE_PROJECT wins" (other OTLP adapters, proxy analytics)', async () => {
      vi.stubEnv('CLAUDE_PROJECT_DIR', sub);
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await resolveSessionProject(sub, 'sibling-session')).toBe('shell-project');
      expect(await resolveProjectAtCwd(sub)).toBe('shell-project');
    });

    it('a native Copilot hook (no CLAUDE_PROJECT_DIR) finds the repo config from a subfolder, like managed Copilot', async () => {
      const copilot = { configuredWins: true, walkFromCwd: true };
      expect(await resolveSessionProject(sub, 'cp-1', copilot)).toBe('g-project');
      expect(await resolveProjectAtCwd(sub, undefined, copilot)).toBe('g-project');
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await resolveSessionProject(sub, 'cp-2', copilot)).toBe('g-project');
    });

    it('without the policy the hook resolution is the plain one (other OTLP adapters, proxy analytics)', async () => {
      expect(await resolveSessionProject(sub, 'plain-1')).toBe('x-project');
    });

    it('only the Claude hook adapter opts into configured-wins', () => {
      const flag = (o: object) => (o as { configuredProjectWins: boolean }).configuredProjectWins;
      expect(flag(new ClaudeCodeOtlpPlugin())).toBe(true);
      expect(flag(new CopilotCliOtlpPlugin())).toBe(true);
    });

    it('an inherited CODEMIE_SESSION_ID classifies a native hook as managed: the exported/shell project stays authoritative', async () => {
      vi.stubEnv('CODEMIE_SESSION_ID', 'managed-1');
      vi.stubEnv('CODEMIE_PROJECT', 'exported-project');
      expect(await nativeProject(sub)).toBe('exported-project');
    });
  });

  describe('native Copilot CLI hook event (real plugin, real config)', () => {
    async function forwardedProject(cwd: string): Promise<unknown> {
      const sent: Record<string, unknown>[] = [];
      const deps = { policy: backendPolicy, ensureOtlpProxy: async () => {}, forwardOtlpEventsToSpool: async (events: Record<string, unknown>[]) => { sent.push(...events); return true; } };
      const raw = JSON.stringify({ sessionId: 'cp-sid', cwd, timestamp: 1700000000000, codemieEventName: 'sessionStart' });
      await new CopilotCliOtlpPlugin().processOtlpEvent(raw, deps as never);
      return sent[0]?.codemie_project_name;
    }

    it('from a subfolder stamps the repo config project, not a shell value, and not the global profile', async () => {
      await writeGlobal({ g: sso('g-project'), x: sso('x-project') }, 'x');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
      vi.stubEnv('CODEMIE_PROJECT', 'shell-project');
      expect(await forwardedProject(sub)).toBe('g-project');
    });

    it('walks from the hook cwd (repo B) even when a parent Claude Code left CLAUDE_PROJECT_DIR in repo A', async () => {
      await writeGlobal({ g: sso('g-project'), x: sso('x-project') }, 'x');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
      const repoA = path.join(tmp, 'repoA');
      await fs.mkdir(path.join(repoA, '.codemie'), { recursive: true });
      await fs.writeFile(path.join(repoA, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, activeProfile: 'x', profiles: {} }));
      vi.stubEnv('CLAUDE_PROJECT_DIR', repoA);
      expect(await forwardedProject(sub)).toBe('g-project');
    });

    it('reads .env from the hook cwd even when CLAUDE_PROJECT_DIR points at another repo', async () => {
      await writeGlobal({ l: { provider: 'litellm', model: 'm', baseUrl: 'https://l.example.com', apiKey: 'k' } }, 'l');
      await writeLocal({ version: 2, activeProfile: 'l', profiles: {} });
      const repoA = path.join(tmp, 'repoA');
      await fs.mkdir(path.join(repoA, '.codemie'), { recursive: true });
      await fs.writeFile(path.join(repoA, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, activeProfile: 'l', profiles: {} }));
      await fs.writeFile(path.join(repoA, '.env'), 'CODEMIE_PROJECT=repo-a-env-project' + String.fromCharCode(10));
      await fs.writeFile(path.join(sub, '.env'), 'CODEMIE_PROJECT=cwd-env-project' + String.fromCharCode(10));
      vi.stubEnv('CLAUDE_PROJECT_DIR', repoA);
      expect(await forwardedProject(sub)).toBe('cwd-env-project');
    });

    it('reads .env from the hook cwd, not from the config dir it walked to', async () => {
      await writeGlobal({ l: { provider: 'litellm', model: 'm', baseUrl: 'https://l.example.com', apiKey: 'k' } }, 'l');
      await writeLocal({ version: 2, activeProfile: 'l', profiles: {} });
      await fs.writeFile(path.join(sub, '.env'), 'CODEMIE_PROJECT=cwd-env-project'+String.fromCharCode(10));
      await fs.writeFile(path.join(repo, '.env'), 'CODEMIE_PROJECT=parent-env-project'+String.fromCharCode(10));
      expect(await forwardedProject(sub)).toBe('cwd-env-project');
    });
  });

  describe('session-proxy hook (the launch destination, no daemon state)', () => {
    const intakeA = 'http://127.0.0.1:47001';
    const intakeB = 'http://127.0.0.1:47002';

    function launchEnv(intake: string, project: string, owner: string): void {
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', intake);
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'test-key');
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OWNER', owner);
      vi.stubEnv('CODEMIE_SYNC_API_URL', `https://${project}.example.com/code-assistant-api`);
      vi.stubEnv('CODEMIE_PROJECT', project);
    }

    type Post = { url: string; headers: Record<string, string>; body: { hookEvents: Record<string, unknown>[] } };

    /** The deps of a session-proxy hook as `codemie hook` builds them: the launch destination, the intake only in the sender. */
    async function sessionProxyDeps(): Promise<{ deps: Record<string, unknown>; posts: Post[]; started: () => number }> {
      const [{ SessionProxyPolicy }, destinationModule, { forwardOtlpEventsToSpool }] = await Promise.all([
        import('@/agents/core/collection-policy.js'),
        import('@/cli/commands/shared/analytics-collection/destination.js'),
        import('@/agents/plugins/utils.js'),
      ]);
      const posts: Post[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        posts.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 200 });
      });
      let started = 0;
      const launch = process.env;
      const intake = destinationModule.intakeFromEnv(launch);
      const deps = {
        policy: new SessionProxyPolicy(),
        destination: destinationModule.destinationFromEnv(launch),
        ensureOtlpProxy: async () => { started++; },
        forwardOtlpEventsToSpool: (events: Record<string, unknown>[], agentName: string, opts?: Record<string, unknown>) =>
          forwardOtlpEventsToSpool(events, agentName, { ...opts, intake } as never),
      };
      return { deps, posts, started: () => started };
    }

    async function sessionProxyHook(sessionId: string): Promise<{ posts: Post[]; started: number }> {
      const { deps, posts, started } = await sessionProxyDeps();
      const raw = JSON.stringify({ sessionId, cwd: sub, timestamp: 1700000000000, codemieEventName: 'sessionStart' });
      await new CopilotCliOtlpPlugin().processOtlpEvent(raw, deps as never);
      return { posts, started: started() };
    }

    beforeEach(async () => {
      await writeGlobal({ g: sso('g-project'), x: sso('x-project') }, 'x');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
      daemonState.throwOnRead = true;
      daemonState.refusedReads = 0;
    });

    afterEach(() => {
      daemonState.throwOnRead = false;
      copilotGate.real = false;
    });

    it('with the real Copilot gate on a never-connected machine a session-proxy launch still posts once (CR-008)', async () => {
      copilotGate.real = true;
      launchEnv(intakeA, 'launch-project', 'dev@example.com');
      const { posts } = await sessionProxyHook('sp-real-gate');

      expect(posts).toHaveLength(1);
      expect(posts[0].url).toBe(`${intakeA}/v1/analytics/hooks`);
    });

    it('the hook process writes no destination record: only the session proxy creates it (CR-005)', async () => {
      launchEnv(intakeA, 'launch-project', 'dev@example.com');
      await sessionProxyHook('sp-no-record');
      const { readSessionDestination } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-destination.js');

      expect(await readSessionDestination('sp-no-record')).toBeNull();
    });

    it('a launch whose profile sets no CODEMIE_PROJECT stamps the project of the previous chain, not an empty one (CR-009)', async () => {
      launchEnv(intakeA, 'launch-project', 'dev@example.com');
      vi.stubEnv('CODEMIE_PROJECT', '');
      const { posts } = await sessionProxyHook('sp-no-project');

      expect(posts).toHaveLength(1);
      expect(posts[0].body.hookEvents[0]?.codemie_project_name).toBe('g-project');
      expect(daemonState.refusedReads).toBe(0);
    });

    it('Claude adapter: SessionStart then UserPromptSubmit each post once to the session proxy with the launch project, no daemon read and no SSO wait (CR-011)', async () => {
      launchEnv(intakeA, 'launch-project', 'dev@example.com');
      vi.stubEnv('CLAUDE_PROJECT_DIR', sub);
      const { CodeMieSSO } = await import('@/providers/plugins/sso/sso.auth.js');
      const { CredentialStore } = await import('@/utils/security.js');
      vi.spyOn(CredentialStore.prototype, 'retrieveJWTCredentials').mockResolvedValue(null);
      const stored = vi.spyOn(CredentialStore.prototype, 'retrieveSSOCredentials').mockResolvedValue({
        cookies: { session: 'test-cookie' },
        apiUrl: 'https://launch-project.example.com/code-assistant-api',
        email: 'dev@example.com',
        timestamp: Date.now(),
      } as never);
      const auth = vi.spyOn(CodeMieSSO.prototype, 'authenticate');
      const { deps, posts } = await sessionProxyDeps();
      const plugin = new ClaudeCodeOtlpPlugin();
      const base = { session_id: '5f0c2c1e-7d0f-4a57-9a55-1c2f6f1f2a11', cwd: sub, transcript_path: path.join(tmp, 'none.jsonl') };

      await plugin.processOtlpEvent(JSON.stringify({ ...base, hook_event_name: 'SessionStart', source: 'startup' }), deps as never);
      await plugin.processOtlpEvent(JSON.stringify({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'hello' }), deps as never);

      expect(posts.map((post) => post.url)).toEqual([`${intakeA}/v1/analytics/hooks`, `${intakeA}/v1/analytics/hooks`]);
      for (const post of posts) {
        expect(post.headers['Authorization']).toBe('Bearer test-key');
        expect(post.body.hookEvents.length).toBeGreaterThan(0);
        expect(post.body.hookEvents[0]?.codemie_project_name).toBe('launch-project');
      }
      expect(auth).not.toHaveBeenCalled();
      expect(daemonState.refusedReads).toBe(0);
      expect(stored).toHaveBeenCalled();
    });

    it('session-proxy hook stamps the launch project with readState stubbed to throw and posts to the session proxy', async () => {
      launchEnv(intakeA, 'launch-project', 'dev@example.com');
      const { posts, started } = await sessionProxyHook('sp-sid');

      expect(posts).toHaveLength(1);
      expect(posts[0].url).toBe(`${intakeA}/v1/analytics/hooks`);
      expect(posts[0].headers['Authorization']).toBe('Bearer test-key');
      expect(Object.keys(posts[0].headers).map((h) => h.toLowerCase())).not.toContain('origin');
      expect(posts[0].body.hookEvents[0]?.codemie_project_name).toBe('launch-project');
      expect(started).toBe(0);
      expect(daemonState.refusedReads).toBe(0);
    });

    it('resume under another profile keeps the destination its first session proxy recorded', async () => {
      launchEnv(intakeA, 'first-project', 'dev@example.com');
      await sessionProxyHook('sp-resumed');
      // The first launch's session proxy records the destination from its own config when it spools the session.
      const { claimSessionDestination } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-destination.js');
      await claimSessionDestination('sp-resumed', {
        project: 'first-project',
        environmentUrl: 'https://first-project.example.com/code-assistant-api',
        owner: 'dev@example.com',
      });
      vi.restoreAllMocks();

      launchEnv(intakeB, 'second-project', 'other@example.com');
      const { posts } = await sessionProxyHook('sp-resumed');

      expect(posts).toHaveLength(1);
      expect(posts[0].url).toBe(`${intakeB}/v1/analytics/hooks`);
      expect(posts[0].body.hookEvents[0]?.codemie_project_name).toBe('first-project');
      expect(daemonState.refusedReads).toBe(0);
    });
  });

  describe('JWT launch hook (the off marker)', () => {
    async function jwtDeps(): Promise<{ deps: Record<string, unknown>; fetchSpy: ReturnType<typeof vi.spyOn>; started: () => number }> {
      await writeGlobal({ g: sso('g-project') }, 'g');
      daemonState.throwOnRead = true;
      daemonState.refusedReads = 0;
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OFF', 'jwt');
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', '');
      vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', '');
      const [{ resolveCollection }, { forwardOtlpEventsToSpool }] = await Promise.all([
        import('@/cli/commands/shared/analytics-collection/resolve.js'),
        import('@/agents/plugins/utils.js'),
      ]);
      const collection = await resolveCollection();
      const destination = await collection.destination();
      expect(destination?.source).toBe('none');

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
      let started = 0;
      const deps = {
        policy: collection.hookPolicy(),
        destination,
        ensureOtlpProxy: async () => { started++; },
        forwardOtlpEventsToSpool,
      };
      return { deps, fetchSpy, started: () => started };
    }

    afterEach(() => {
      daemonState.throwOnRead = false;
    });

    it('JWT launch hook sends nothing and starts no daemon', async () => {
      const { deps, fetchSpy, started } = await jwtDeps();
      const raw = JSON.stringify({ sessionId: 'jwt-sid', cwd: sub, timestamp: 1700000000000, codemieEventName: 'sessionStart' });
      await new CopilotCliOtlpPlugin().processOtlpEvent(raw, deps as never);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(started()).toBe(0);
      expect(daemonState.refusedReads).toBe(0);
    });

    it.each([
      ['userPromptTransformed', { transformedPrompt: 'do it', prompt: 'do it' }],
      ['preToolUse', { toolName: 'bash', toolArgs: '{"command":"ls"}' }],
    ])('a Copilot enforced event (%s) of a JWT launch runs no gate: no output, no block, no fetch (CR-006)', async (codemieEventName, extra) => {
      const { deps, fetchSpy, started } = await jwtDeps();
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const plugin = new CopilotCliOtlpPlugin();
      const gates = vi.spyOn(plugin as unknown as { isTracked: () => Promise<boolean> }, 'isTracked');
      const raw = JSON.stringify({ sessionId: 'jwt-sid', cwd: sub, timestamp: 1700000000000, codemieEventName, ...extra });

      await plugin.processOtlpEvent(raw, deps as never);

      expect(gates).not.toHaveBeenCalled();
      expect(out).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(started()).toBe(0);
      expect(daemonState.refusedReads).toBe(0);
    });

    it('a Claude UserPromptSubmit of a JWT launch runs no gate and no SSO auth: no output, no fetch (CR-006)', async () => {
      const { deps, fetchSpy } = await jwtDeps();
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { CredentialStore } = await import('@/utils/security.js');
      const stored = vi.spyOn(CredentialStore.prototype, 'retrieveSSOCredentials');
      const plugin = new ClaudeCodeOtlpPlugin();
      const gates = vi.spyOn(plugin as unknown as { isTracked: () => Promise<boolean> }, 'isTracked');
      const raw = JSON.stringify({
        hook_event_name: 'UserPromptSubmit', session_id: '5f0c2c1e-7d0f-4a57-9a55-1c2f6f1f2a12', cwd: sub, prompt: 'hello',
        transcript_path: path.join(tmp, 'none.jsonl'),
      });

      await plugin.processOtlpEvent(raw, deps as never);

      expect(gates).not.toHaveBeenCalled();
      expect(out).not.toHaveBeenCalled();
      expect(stored).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(daemonState.refusedReads).toBe(0);
    });
  });

  describe('Copilot folder-change recheck reads .env like the stamp does', () => {
    it('resolveProjectAtCwd takes the hook cwd .env, not the walked-to config dir .env', async () => {
      await writeGlobal({ l: { provider: 'litellm', model: 'm', baseUrl: 'https://l.example.com', apiKey: 'k' } }, 'l');
      await writeLocal({ version: 2, activeProfile: 'l', profiles: {} });
      await fs.writeFile(path.join(sub, '.env'), 'CODEMIE_PROJECT=cwd-env-project' + String.fromCharCode(10));
      await fs.writeFile(path.join(repo, '.env'), 'CODEMIE_PROJECT=parent-env-project' + String.fromCharCode(10));
      expect(await resolveProjectAtCwd(sub, undefined, { configuredWins: true, walkFromCwd: true })).toBe('cwd-env-project');
    });
  });

  describe('config lookup boundary', () => {
    const localCfg = JSON.stringify({ version: 2, activeProfile: 'g', profiles: {} });
    const putLocal = async (dir: string): Promise<void> => {
      await fs.mkdir(path.join(dir, '.codemie'), { recursive: true });
      await fs.writeFile(path.join(dir, '.codemie', 'codemie-cli.config.json'), localCfg);
    };

    it('a config above the Git worktree root is ignored and the launch dir is used', async () => {
      await writeGlobal({ g: sso('g-project'), x: sso('x-project') }, 'x');
      const outer = path.join(tmp, 'outer');
      const gitRepo = path.join(outer, 'repo');
      const deep = path.join(gitRepo, 'pkg', 'sub');
      await fs.mkdir(path.join(gitRepo, '.git'), { recursive: true });
      await fs.mkdir(deep, { recursive: true });
      await putLocal(outer);
      expect(await findNearestConfigDir(deep)).toBe(deep);
      expect(await managedProject(deep)).toBe('x-project');
    });

    it('the worktree root itself is included, for a normal repo and a linked-worktree style .git file (marker only, Git metadata is not validated)', async () => {
      for (const kind of ['dir', 'file'] as const) {
        const root = path.join(tmp, `wt-${kind}`);
        const deep = path.join(root, 'a', 'b');
        await fs.mkdir(deep, { recursive: true });
        if (kind === 'dir') await fs.mkdir(path.join(root, '.git'));
        else await fs.writeFile(path.join(root, '.git'), 'gitdir: ../elsewhere');
        await putLocal(root);
        expect(await findNearestConfigDir(deep)).toBe(root);
      }
    });

    it('the nearest config inside the repo wins, and the launch dir own config is always honored', async () => {
      const root = path.join(tmp, 'nested');
      const mid = path.join(root, 'apps', 'web');
      const deep = path.join(mid, 'src');
      await fs.mkdir(path.join(root, '.git'), { recursive: true });
      await fs.mkdir(deep, { recursive: true });
      await putLocal(root);
      await putLocal(mid);
      expect(await findNearestConfigDir(deep)).toBe(mid);
      expect(await findNearestConfigDir(mid)).toBe(mid);
    });

    it('outside a Git worktree only the launch dir is considered, never an ancestor config', async () => {
      const plain = path.join(tmp, 'plain');
      const deep = path.join(plain, 'sub');
      await fs.mkdir(deep, { recursive: true });
      await putLocal(plain);
      expect(await findNearestConfigDir(deep)).toBe(deep);
      await putLocal(deep);
      expect(await findNearestConfigDir(deep)).toBe(deep);
    });

    it('the global config file is not a local override, even below the dir that holds it inside a repo', async () => {
      const ws = path.join(tmp, 'ws');
      const proj = path.join(ws, 'proj', 'sub');
      await fs.mkdir(proj, { recursive: true });
      await fs.mkdir(path.join(ws, '.git'), { recursive: true });
      await fs.mkdir(path.join(ws, '.codemie'), { recursive: true });
      vi.stubEnv('CODEMIE_HOME', path.join(ws, '.codemie'));
      await fs.writeFile(
        path.join(ws, '.codemie', 'codemie-cli.config.json'),
        JSON.stringify({ version: 2, activeProfile: 'x', profiles: { x: sso('x-project') } })
      );
      expect(await findNearestConfigDir(proj)).toBe(proj);
      expect(await managedProject(proj)).toBe('x-project');
      // The start dir that holds the global config file is skipped too: no local scope there.
      expect(await findNearestConfigDir(ws)).toBe(ws);
      expect(await ConfigLoader.hasLocalConfig(ws)).toBe(false);
    });
  });

  describe('launch from the directory that holds the global config', () => {
    it('hands the agent the selected profile project, not the legacy workspace project', async () => {
      // CODEMIE_HOME is <tmp>/home, so <tmp> is the working dir whose `.codemie` is the global config dir.
      const holder = path.join(tmp, 'holder');
      await fs.mkdir(path.join(holder, '.codemie'), { recursive: true });
      vi.stubEnv('CODEMIE_HOME', path.join(holder, '.codemie'));
      await fs.writeFile(
        path.join(holder, '.codemie', 'codemie-cli.config.json'),
        JSON.stringify({
          version: 2,
          activeProfile: 'p',
          profiles: { p: sso('own-project') },
          workspace: { codeMieProject: 'legacy-project' },
        })
      );

      vi.spyOn(process, 'cwd').mockReturnValue(holder);
      const run = vi.fn().mockResolvedValue(undefined);
      const cli = new AgentCLI(adapter(run)) as unknown as { handleRun: (a: string[], o: Record<string, unknown>) => Promise<void> };
      await cli.handleRun([], { task: 'x' });
      const env = run.mock.calls[0][1] as Record<string, string>;

      // CODEMIE_PROJECT is what the proxy sends as X-CodeMie-Project.
      expect(env.CODEMIE_PROJECT).toBe('own-project');
      expect(env.CODEMIE_PROJECT_BINDING).not.toBe('local');
    });
  });

  describe('.env stays in the launch cwd', () => {
    it('reads sub/.env, not the parent .env, while config comes from the repo .codemie', async () => {
      await writeGlobal({ g: sso('g-project') }, 'g');
      await writeLocal({ version: 2, activeProfile: 'g', profiles: {} });
      await fs.writeFile(path.join(sub, '.env'), 'CODEMIE_TIMEOUT=111\n');
      await fs.writeFile(path.join(repo, '.env'), 'CODEMIE_TIMEOUT=222\n');
      vi.spyOn(process, 'cwd').mockReturnValue(sub);
      const run = vi.fn().mockResolvedValue(undefined);
      const cli = new AgentCLI(adapter(run)) as unknown as { handleRun: (a: string[], o: Record<string, unknown>) => Promise<void> };
      await cli.handleRun([], { task: 'x' });
      expect((run.mock.calls[0][1] as Record<string, string>).CODEMIE_PROJECT).toBe('g-project');
      expect(process.env.CODEMIE_TIMEOUT).toBe('111');
    });
  });
});
