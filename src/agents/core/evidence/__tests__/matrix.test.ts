import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { evidenceDir } from '../record-store.js';
const backendPolicy = new BackendPolicy();
/**
 * AC1/AC11 matrix: both session classes (codemie, unknown) x managed/native x
 * user / project-in-allowlist / project-outside, plus the analytics opt-out (disabled, excluded project), through the
 * real Claude analytics gate (#711), routing, stampEvidence, record-store and classify.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const m = vi.hoisted(() => ({ project: undefined as string | undefined, home: '' }));

vi.mock('@/utils/paths.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/paths.js')>()),
  resolveHomeDir: (relativePath = '') => `${m.home}/${relativePath}`,
}));

vi.mock('@/utils/processes.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/processes.js')>()),
  detectGitBranch: async () => 'main',
  detectGitRemoteRepo: async () => 'org/repo',
  getRawGitOrigin: async () => 'https://user:secret@git.example.com/org/repo.git',
}));
vi.mock('../../hook-credentials.js', async () => {
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  return {
    resolveHookCredentials: async () =>
      toSSOAuth(
        {
          type: 'cookie',
          record: {
            cookies: { codemie_access_token: `h.${Buffer.from(JSON.stringify({ email: 'dev@example.com' })).toString('base64url')}.s` },
            apiUrl: 'https://analytics.example.com',
          },
        },
        'https://analytics.example.com',
      ),
  };
});
vi.mock('../../identity-resolver.js', async (orig) => ({
  ...(await orig<typeof import('../../identity-resolver.js')>()),
  resolveIdentity: async () => ({ developerName: 'dev@example.com', identitySource: 'jwt' }),
}));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    getActiveProfileName: async () => 'work',
    analyticsProjectOf: async () => undefined,
    load: async () => ({ codeMieProject: m.project }),
    hasLocalConfig: async () => false,
    resolveProfileIdentity: async () => ({ projectOrigin: 'profile' }),
    isLocalProfile: async () => false,
  },
}));
vi.mock('@/utils/cli-updater.js', () => ({ getCurrentCliVersion: async () => '1.0.0' }));
vi.mock('../../session-project-pin.js', () => ({
  readPinnedProjectName: async () => undefined,
  pinProjectName: async (_s: string, p: string) => ({ project: p }),
}));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { OtlpAgentAdapter } = await import('../../OtlpAgentAdapter.js');
const { routedViaCodemie, launchMode } = await import('../routing.js');
const { classify } = await import('../classify.js');
const { evaluateClaudeAnalyticsGate } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js');
type Routing = import('../routing.js').RoutingInput;

const GATEWAY = 'https://llm-gateway.example.com'; // model gateway; analytics is analytics.example.com
const PROXY = 'http://127.0.0.1:5555'; // local proxy
const DIRECT = 'https://api.anthropic.com';

const managedEnv = { CODEMIE_SESSION_ID: 'x', CODEMIE_BASE_URL: PROXY, CODEMIE_TARGET_API_URL: GATEWAY };
interface Row {
  name: string; env: Record<string, string>; settings?: string; provider: boolean; routed: boolean; proof: 'proven' | 'unproven';
  cls: string;
}
const rows: Row[] = [
  { name: 'managed routed', env: { ...managedEnv, ANTHROPIC_BASE_URL: PROXY }, provider: true, routed: true, proof: 'proven', cls: 'codemie' },
  { name: 'managed direct subscription', env: { CODEMIE_SESSION_ID: 'x', ANTHROPIC_BASE_URL: DIRECT }, provider: false, routed: false, proof: 'proven', cls: 'unknown' },
  { name: 'managed, settings.json override away from the proxy', env: { ...managedEnv, ANTHROPIC_BASE_URL: PROXY }, settings: DIRECT, provider: true, routed: false, proof: 'unproven', cls: 'unknown' },
  { name: 'native with the configured gateway', env: { ANTHROPIC_BASE_URL: GATEWAY }, provider: true, routed: true, proof: 'proven', cls: 'codemie' },
  { name: 'native positively direct', env: { ANTHROPIC_BASE_URL: DIRECT }, provider: false, routed: false, proof: 'proven', cls: 'unknown' },
  { name: 'native with an unmatched endpoint', env: { ANTHROPIC_BASE_URL: 'https://other.example.net' }, provider: true, routed: false, proof: 'unproven', cls: 'unknown' },
];
const scopes = [
  { scope: 'user', project: undefined, allowlist: undefined, prefs: {}, tracked: true, source: 'none' },
  { scope: 'project in allowlist', project: 'proj-1', allowlist: ['/repo'], prefs: {}, tracked: true, source: 'profile' },
  { scope: 'project outside allowlist', project: 'proj-1', allowlist: ['/other'], prefs: {}, tracked: false, source: '' },
  // #711 opt-out: nothing stamped, spooled or proxied, whatever the routing or classification evidence would be.
  { scope: 'analytics disabled', project: undefined, allowlist: undefined, prefs: { enabled: false }, tracked: false, source: '' },
  { scope: 'project excluded', project: undefined, allowlist: undefined, prefs: { excludedProjects: ['/repo'] }, tracked: false, source: '' },
] as const;

let current: { row: Row } | undefined;
class Adapter extends OtlpAgentAdapter<{ cwd: string; sessionId: string }> {
  readonly name = 'fake';
  protected parseHookInput(raw: string) { return JSON.parse(raw); }

  // The real post-#711 gate (preferences + allowlist), not a stub: the opt-out precedes every side effect.
  protected async isTracked(i: { cwd: string }): Promise<boolean> { return (await evaluateClaudeAnalyticsGate(i.cwd)).tracked; }
  protected requiresSpoolAcceptance(): boolean { return false; }
  protected async evaluate() { return { decision: 'forward' as const, payload: [{ a: 1 }] }; }
  protected async resolveAgentFields() { return {}; }
  protected resolveEventType() { return 'fake.event'; }
  protected buildEventId(e: Record<string, unknown>) { return String(e['type']); }
  protected extractHookContext(i: { cwd: string; sessionId: string }) {
    const { row } = current!;
    const input: Routing = { env: row.env, codemieProvider: row.provider, profileBaseUrl: GATEWAY, ...(row.settings ? { settingsEnv: { ANTHROPIC_BASE_URL: row.settings } } : {}) };
    return { cwd: i.cwd, sessionId: i.sessionId, evidenceInputs: { routing: routedViaCodemie(input) } };
  }
}

let home: string;
function writeGateInputs(allowlist: readonly string[] | undefined, prefs: Record<string, unknown>): void {
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codemie'), { recursive: true });
  const env = allowlist ? { CODEMIE_ANALYTICS_PROJECT_FILTER: JSON.stringify(allowlist) } : {};
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env }));
  if (Object.keys(prefs).length > 0) {
    writeFileSync(join(home, '.codemie', 'claude-analytics.json'), JSON.stringify({ version: 1, enabled: true, excludedProjects: [], ...prefs }));
  }
}
const saved: Record<string, string | undefined> = {};
const KEYS = ['CODEMIE_HOME', 'CODEMIE_SESSION_ID', 'CODEMIE_PROJECT', 'CLAUDE_PROJECT_DIR', 'CODEMIE_BASE_URL', 'CODEMIE_TARGET_API_URL', 'ANTHROPIC_BASE_URL'];
beforeEach(() => {
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  home = mkdtempSync(join(tmpdir(), 'evidence-matrix-'));
  process.env.CODEMIE_HOME = join(home, '.codemie');
  m.home = home;
});
afterEach(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(home, { recursive: true, force: true });
});

describe('AC1 routing x launch mode x scope matrix', () => {
  for (const row of rows) {
    for (const sc of scopes) {
      it(`${row.name} / ${sc.scope}`, async () => {
        Object.assign(process.env, row.env);
        m.project = sc.project;
        current = { row };
        writeGateInputs(sc.allowlist, sc.prefs);
        const forward = vi.fn(async () => true);
        const proxy = vi.fn(async () => {});
        await new Adapter().processOtlpEvent(JSON.stringify({ cwd: '/repo', sessionId: 's1' }), {
          policy: backendPolicy,
          ensureOtlpProxy: proxy,
          forwardOtlpEventsToSpool: forward,
        });

        const dir = evidenceDir();
        const files = (() => { try { return readdirSync(dir); } catch { return []; } })();
        if (!sc.tracked) {
          // Untracked project: nothing stamped, nothing spooled, daemon not started.
          expect(files).toEqual([]);
          expect(forward).not.toHaveBeenCalled();
          expect(proxy).not.toHaveBeenCalled();
          return;
        }
        expect(forward).toHaveBeenCalledWith(expect.any(Array), 'fake', { evidenceV: 1 });
        const record = JSON.parse(readFileSync(join(dir, files[0]), 'utf-8'));
        expect(record).toMatchObject({
          session_id: 's1',
          launch_mode: launchMode(row.env),
          routed_via_codemie: row.routed,
          routing_proof: row.proof,
          project_source: sc.source,
          repo_key: 'git.example.com/org/repo',
        });
        expect(record.project).toBe(sc.project);
        expect(JSON.stringify(record)).not.toContain('secret');

        expect(classify(record.routed_via_codemie)).toBe(row.cls);
      });
    }
  }
});
