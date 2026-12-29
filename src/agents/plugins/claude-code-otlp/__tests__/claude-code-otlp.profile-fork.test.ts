import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const identityMock = vi.fn();
const gateMock = vi.fn();
const projectMock = vi.fn();
const prefsMock = vi.fn();
const authGateMock = vi.fn();
const authProfileMock = vi.fn();
const credsMock = vi.fn();
const targetMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));

vi.mock('@/agents/core/evidence/hook-identity.js', () => ({ currentEvidenceIdentity: identityMock }));
vi.mock('../claude-code-otlp.gate.js', () => ({ evaluateClaudeAnalyticsGate: gateMock }));
vi.mock('@/providers/plugins/sso/sso.auth-gate.js', () => ({ ensureCodeMieSsoAuthOrWait: authGateMock }));
vi.mock('@/agents/core/hook-auth-profile.js', () => ({ resolveHookAuthProfile: authProfileMock }));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: credsMock }));
vi.mock('@/cli/commands/proxy/cold-start-target.js', () => ({ coldStartTarget: targetMock }));
vi.mock('@/agents/core/event-fields/identity-fields.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveProjectAtCwd: projectMock,
}));
vi.mock('../claude-code-otlp.preferences.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readClaudeAnalyticsPreferences: prefsMock,
}));

const api = 'https://api.example.com';
const owner = 'o'.repeat(64);
const parent = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const ENV_KEYS = ['CODEMIE_SESSION_ID', 'CODEMIE_AGENT', 'CODEMIE_RESUME_SESSION_ID', 'CODEMIE_CLAUDE_PROFILE_FORK'];

let home: string;
let dir: string;
let prevHome: string | undefined;
let prevEnv: Record<string, string | undefined>;

type Gate = { transitionGate(i: object): Promise<string>; holdsUntilDelivered(i: object): boolean };
let outcome: { gate: string; holds: boolean };

async function run(over: { input?: Record<string, unknown>; state?: Record<string, unknown> } = {}) {
  const { ClaudeCodeOtlpPlugin } = await import('../claude-code-otlp.plugin.js');
  const ps = await import('../transcript/parse-state.js');
  if (over.state) await ps.saveParseState(id, { ...ps.createParseState(), ...over.state });
  const plugin = new ClaudeCodeOtlpPlugin();
  const gated = plugin as unknown as Gate;
  const input = {
    hook_event_name: 'SessionStart', session_id: id, cwd: join(tmpdir(), 'work'),
    transcript_path: join(dir, id + '.jsonl'), source: 'fork', ...over.input,
  };
  const gate = await gated.transitionGate(input);
  outcome = { gate, holds: gated.holdsUntilDelivered(input) };
  return ps.loadParseState(id);
}

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'pfork-'));
  dir = join(home, 'projects');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, parent + '.jsonl'),
    [{ uuid: 'u1', type: 'user' }, { uuid: 'u2', type: 'assistant' }, { type: 'continued-in', uuid: 'skip' }]
      .map((r) => JSON.stringify(r)).join('\n') + '\n');
  mkdirSync(join(dir, parent, 'subagents'), { recursive: true });
  writeFileSync(join(dir, parent, 'subagents', 'agent-a1.jsonl'), '');
  writeFileSync(join(dir, id + '.jsonl'), '');
  prevHome = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.CODEMIE_SESSION_ID = 'codemie-session';
  process.env.CODEMIE_AGENT = 'claude';
  process.env.CODEMIE_RESUME_SESSION_ID = parent;
  process.env.CODEMIE_CLAUDE_PROFILE_FORK = id;
  delete process.env.CODEMIE_SESSION_ORIGIN;
  identityMock.mockResolvedValue({ api_identity: api, owner_hash: owner });
  gateMock.mockResolvedValue({ tracked: true, reason: 'tracked' });
  projectMock.mockResolvedValue('proj');
  prefsMock.mockResolvedValue({ kind: 'ok', value: { collectionGeneration: 0 } });
  authProfileMock.mockResolvedValue({ provider: 'ai-run-sso', ssoUrl: 'https://sso.example.com', baseUrl: api });
  authGateMock.mockResolvedValue({ ok: true });
  credsMock.mockReset().mockResolvedValue(null);
  targetMock.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
  if (prevHome === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

const notInherited = (s: Record<string, unknown>) => {
  expect(outcome).toEqual({ gate: 'stop', holds: false });
  expect(s.inheritedUuids).toBeUndefined();
  expect(s.inheritedAgentIds).toBeUndefined();
  expect(s.inheritedResolved).toBeUndefined();
};

describe('Claude profile fork state inheritance', () => {
  it('records the parent transcript uuids and subagent ids without reading the parent parse state', async () => {
    const ps = await import('../transcript/parse-state.js');
    await ps.saveParseState(parent, { ...ps.createParseState(), gitHeadStart: 'PARENT-ONLY', mainOffset: 99 });
    const s = await run();
    expect(s.inheritedUuids).toEqual(['u1', 'u2']);
    expect(s.inheritedAgentIds).toEqual(['a1']);
    expect(s.inheritedResolved).toBe(true);
    expect(outcome).toEqual({ gate: 'continue', holds: true });
    expect(s.gitHeadStart).toBe('');
    expect(s.mainOffset).toBe(0);
  });

  it('rejects a source other than fork or resume (compact)', async () => {
    notInherited(await run({ input: { source: 'compact' } }));
  });

  it('accepts source resume when the id matches the fork env', async () => {
    const s = await run({ input: { source: 'resume' } });
    expect(s.inheritedUuids).toEqual(['u1', 'u2']);
    expect(outcome).toEqual({ gate: 'continue', holds: true });
  });

  it('rejects source resume when the id differs from the fork env', async () => {
    process.env.CODEMIE_CLAUDE_PROFILE_FORK = '33333333-3333-4333-8333-333333333333';
    notInherited(await run({ input: { source: 'resume' } }));
  });

  it('rejects a session id that differs from the fork env', async () => {
    process.env.CODEMIE_CLAUDE_PROFILE_FORK = '33333333-3333-4333-8333-333333333333';
    notInherited(await run());
  });

  it('rejects a transcript whose basename is not <id>.jsonl', async () => {
    notInherited(await run({ input: { transcript_path: join(dir, 'other.jsonl') } }));
  });

  it('rejects a parent that is not in CODEMIE_RESUME_SESSION_ID', async () => {
    delete process.env.CODEMIE_RESUME_SESSION_ID;
    notInherited(await run());
  });

  it('rejects a parent id that is not a UUID even when its transcript exists', async () => {
    writeFileSync(join(dir, 'not-a-uuid.jsonl'), JSON.stringify({ uuid: 'u9' }) + '\n');
    process.env.CODEMIE_RESUME_SESSION_ID = 'not-a-uuid';
    notInherited(await run());
  });

  it('rejects a fork state that already has sessionStartedAt', async () => {
    const s = await run({ state: { sessionStartedAt: '2026-01-01T00:00:00Z' } });
    notInherited(s);
  });

  it('rejects a fork state that already has mainOffset', async () => {
    notInherited(await run({ state: { mainOffset: 5 } }));
  });
});
