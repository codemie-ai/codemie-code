/**
 * Conversation sync of a claude-acp run matches codemie-claude: sub-agent content is kept, each chat
 * keeps its own conversation id and the conversations go to the `claude` folder. The real lifecycle
 * runs end to end over temp HOME / CODEMIE_HOME / cwd / CLAUDE_CONFIG_DIR; only the upload is stubbed.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';

vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(),
    setAgentName: vi.fn(), setSessionId: vi.fn(), setProfileName: vi.fn(),
    runWithContext: (_ctx: unknown, fn: () => unknown) => fn(),
  },
}));

const { upsertConversation } = vi.hoisted(() => ({ upsertConversation: vi.fn() }));
vi.mock('@/providers/plugins/sso/session/processors/conversations/apiClient.js', () => ({
  createApiClient: () => ({ upsertConversation }),
}));

const SESSION_ID = '00000000-0000-4000-8000-0000000000f7';
const KEYS = ['HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEMIE_SESSION_ID', 'CODEMIE_PROVIDER', 'CODEMIE_AGENT'] as const;

let root: string;
let cwd: string;
let originalCwd: string;
const saved: Record<string, string | undefined> = {};

const sessionsDir = () => join(root, 'codemie', 'sessions');
const projectDir = () => join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));

/** One chat: a prompt, an `Agent`-less sub-agent call (Task) whose child file sits next to the transcript, and a reply. */
function chat(id: string, startMs: number, withSubagent: boolean): void {
  const at = (n: number) => new Date(startMs + n * 1000).toISOString();
  const common = { userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: id, version: '2.1.331', gitBranch: 'HEAD', isSidechain: false };
  const lines: Record<string, unknown>[] = [
    { ...common, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: at(0), message: { role: 'user', content: `prompt of ${id}` } },
  ];
  if (withSubagent) {
    lines.push(
      { ...common, type: 'assistant', uuid: `${id}-a1`, parentUuid: `${id}-u1`, timestamp: at(1), message: { role: 'assistant', model: 'claude-sonnet-4-6', id: `msg_${id}_1`, content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Task', input: { subagent_type: 'Explore', description: 'look around', prompt: 'explore' } }], usage: { input_tokens: 5, output_tokens: 5 } } },
      { ...common, type: 'user', uuid: `${id}-r1`, parentUuid: `${id}-a1`, timestamp: at(2), toolUseResult: { agentId: 'child' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: 'done' }] } },
    );
  }
  lines.push({ ...common, type: 'assistant', uuid: `${id}-a2`, parentUuid: `${id}-u1`, timestamp: at(3), message: { role: 'assistant', model: 'claude-sonnet-4-6', id: `msg_${id}_2`, content: [{ type: 'text', text: `reply of ${id}` }], usage: { input_tokens: 5, output_tokens: 5 } } });
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(join(projectDir(), `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (withSubagent) {
    const child = [
      { type: 'user', uuid: `${id}-s1`, isSidechain: true, agentId: 'child', sessionId: id, timestamp: at(1.5 as number), message: { role: 'user', content: 'explore the repo' } },
      { type: 'assistant', uuid: `${id}-s2`, isSidechain: true, agentId: 'child', sessionId: id, timestamp: at(1.8 as number), message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}_read`, name: 'Explore', input: {} }] } },
    ];
    mkdirSync(join(projectDir(), id, 'subagents'), { recursive: true });
    writeFileSync(join(projectDir(), id, 'subagents', 'agent-child.jsonl'), child.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
}

/** The conversation payloads the run queued: [{ conversationId, thoughts }] in queue order. */
function queuedConversations(): Array<{ conversationId: string; thoughts: string[] }> {
  const file = readdirSync(sessionsDir()).find((n) => n.endsWith('_conversation.jsonl'));
  if (!file) return [];
  return readFileSync(join(sessionsDir(), file), 'utf-8').trim().split('\n').filter(Boolean).map((l) => {
    const { payload } = JSON.parse(l) as { payload: { conversationId: string; history: Array<{ thoughts?: Array<{ author_name?: string; id?: string }> }> } };
    const names = payload.history.flatMap((h) => (h.thoughts ?? []).flatMap((t) => [t.author_name ?? t.id ?? '']));
    return { conversationId: payload.conversationId, thoughts: names };
  });
}

async function runAcp(chats: Array<{ id: string; offsetMs: number; withSubagent: boolean }>): Promise<void> {
  const { ClaudeAcpPluginMetadata } = await import('../claude-acp.plugin.js');
  const env = { CODEMIE_SESSION_ID: SESSION_ID, CODEMIE_AGENT: 'claude-acp', CODEMIE_PROVIDER: 'litellm', CODEMIE_CLIENT_TYPE: 'codemie-claude-acp' } as NodeJS.ProcessEnv;
  await ClaudeAcpPluginMetadata.lifecycle!.onSessionStart!(SESSION_ID, env);
  const { startTime } = JSON.parse(readFileSync(join(sessionsDir(), `${SESSION_ID}.json`), 'utf-8')) as { startTime: number };
  for (const c of chats) chat(c.id, startTime + c.offsetMs, c.withSubagent);
  await ClaudeAcpPluginMetadata.lifecycle!.onSessionEnd!(0, env);
}

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-acp-conv-')));
  mkdirSync(join(root, 'home'));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  mkdirSync(sessionsDir(), { recursive: true });
  process.env.HOME = join(root, 'home');
  process.env.CODEMIE_HOME = join(root, 'codemie');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEMIE_SESSION_ID = SESSION_ID;
  process.env.CODEMIE_PROVIDER = 'litellm';
  process.env.CODEMIE_AGENT = 'claude-acp';
  process.chdir(cwd);
  upsertConversation.mockReset();
  upsertConversation.mockResolvedValue({ success: true, message: 'ok', new_messages: 1, total_messages: 1 });
  vi.resetModules();
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('claude-acp conversation sync', () => {
  it('keeps the sub-agent content of a live chat: both the Task and the Explore thought', async () => {
    await runAcp([{ id: 'a1', offsetMs: 1000, withSubagent: true }]);
    const convs = queuedConversations();
    expect(convs.map((c) => c.conversationId)).toEqual(['a1']);
    expect(convs[0].thoughts).toEqual(expect.arrayContaining(['Task', 'Explore']));
  });

  it('keeps two live chats under separate conversation ids, not the CodeMie session id', async () => {
    await runAcp([{ id: 'a1', offsetMs: 1000, withSubagent: false }, { id: 'a2', offsetMs: 60_000, withSubagent: false }]);
    expect(queuedConversations().map((c) => c.conversationId).sort()).toEqual(['a1', 'a2']);
  });
});

describe('conversation folder of a claude-acp run', () => {
  async function folderFor(clientType: string, agentName: string): Promise<string> {
    const conversations = join(root, 'codemie', 'sessions', `${SESSION_ID}_conversation.jsonl`);
    mkdirSync(dirname(conversations), { recursive: true });
    writeFileSync(conversations, JSON.stringify({
      payloadId: `${SESSION_ID}@1`, timestamp: Date.now(), isTurnContinuation: false, historyIndices: [0], messageCount: 1,
      lastProcessedMessageUuid: `${SESSION_ID}@1`, payload: { conversationId: SESSION_ID, history: [{ role: 'User', message: 'hi' }] }, status: 'pending',
    }) + '\n');
    const { createSyncProcessor } = await import('@/providers/plugins/sso/session/processors/conversations/syncProcessor.js');
    await createSyncProcessor().process(
      { sessionId: SESSION_ID, agentName } as never,
      { apiBaseUrl: 'https://codemie.test', cookies: '', clientType, version: '1.0.0', dryRun: false } as never
    );
    expect(upsertConversation).toHaveBeenCalledTimes(1);
    return upsertConversation.mock.calls[0][3];
  }

  it.each([['codemie-claude-acp', 'unknown'], ['unknown', 'claude-acp']])('files client %s / agent %s under the claude folder', async (clientType, agentName) => {
    expect(await folderFor(clientType, agentName)).toBe('claude');
  });
});
