/**
 * Native (unmanaged) Gemini session synthesis.
 *
 * A Gemini chat is a ConversationRecord, not a Claude transcript: replies are `type: 'gemini'`
 * messages carrying a top-level `model`, and one prompt can draw many replies (one per tool
 * round trip). These tests parse real chat files with the real adapter, then pin what a bare
 * `gemini` run must be reported as.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { synthesizeRawSession } from '../native-loader.js';
import type { ParsedSession } from '@/agents/core/session/BaseSessionAdapter.js';
import type { SessionDescriptor } from '@/agents/core/session/discovery-types.js';
import { GeminiSessionAdapter } from '@/agents/plugins/gemini/gemini.session-adapter.js';
import { GeminiPluginMetadata } from '@/agents/plugins/gemini/gemini.plugin.js';

const descriptor: SessionDescriptor = {
  sessionId: '33333333-0000-4000-8000-000000000001',
  filePath: '/chats/session-2026-10-29T10-00-qa000001.json',
  createdAt: 1_000,
  updatedAt: 2_000,
  agentName: 'gemini',
};

const CHAT_HEADER = {
  sessionId: descriptor.sessionId,
  projectHash: 'qahash',
  startTime: '2026-10-29T10:00:00.000Z',
  lastUpdated: '2026-10-29T10:01:10.000Z',
};

type ChatMessage = Record<string, unknown>;

function userMessage(id: string, timestamp: string, content: unknown): ChatMessage {
  return { id, timestamp, type: 'user', content };
}

function geminiMessage(id: string, timestamp: string, model?: string): ChatMessage {
  return { id, timestamp, type: 'gemini', content: `answer ${id}`, ...(model && { model }) };
}

/** The attached ticket chat: two prompts, one reply from each of two models. */
const ticketMessages: ChatMessage[] = [
  userMessage('m1', '2026-10-29T10:00:00.000Z', 'QA-BUG4 first prompt'),
  { ...geminiMessage('m2', '2026-10-29T10:00:20.000Z', 'gemini-2.5-pro'), tokens: { input: 120, output: 30, cached: 0, thoughts: 5, tool: 0, total: 155 } },
  userMessage('m3', '2026-10-29T10:00:40.000Z', 'QA-BUG4 second prompt'),
  { ...geminiMessage('m4', '2026-10-29T10:01:10.000Z', 'gemini-2.5-flash'), tokens: { input: 200, output: 40, cached: 100, thoughts: 0, tool: 0, total: 340 } },
];

let chatsDir: string;

beforeEach(() => {
  chatsDir = mkdtempSync(join(tmpdir(), 'native-loader-gemini-'));
});

afterEach(() => {
  rmSync(chatsDir, { recursive: true, force: true });
});

/** Writes the chat as a `.json` record, or as `.jsonl`: a header line, then one line per message. */
function writeChat(format: 'json' | 'jsonl', messages: ChatMessage[]): string {
  const filePath = join(chatsDir, `session-chat.${format}`);
  const body =
    format === 'json'
      ? JSON.stringify({ ...CHAT_HEADER, messages })
      : [CHAT_HEADER, ...messages].map((line) => JSON.stringify(line)).join('\n');
  writeFileSync(filePath, body);
  return filePath;
}

function parseChat(filePath: string): Promise<ParsedSession> {
  return new GeminiSessionAdapter(GeminiPluginMetadata).parseSessionFile(filePath, descriptor.sessionId);
}

async function synthesizeChat(format: 'json' | 'jsonl', messages: ChatMessage[]): Promise<ReturnType<typeof synthesizeRawSession>> {
  return synthesizeRawSession('gemini', descriptor, await parseChat(writeChat(format, messages)));
}

describe('synthesizeRawSession — gemini turns and models', () => {
  // @case gemini_native_turns_models_TC_001
  it.each(['json', 'jsonl'] as const)('counts a reply per turn and lists each reply\'s model, from a .%s chat', async (format) => {
    const raw = await synthesizeChat(format, ticketMessages);

    expect(raw.deltas).toHaveLength(2);
    expect(raw.endEvent!.data.totalTurns).toBe(2);
    expect(raw.deltas[0].models).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
  });

  // @case gemini_native_turns_models_TC_002
  it('counts every reply of a tool-using prompt, and keeps no model for a reply that names none', async () => {
    // The reply count is the turn count, the same figure the tokens and cost are attributed on.
    // A reply with no `model` (an `assistant`-typed message here) still counts as a turn.
    const raw = await synthesizeChat('json', [
      userMessage('u1', '2026-10-29T10:00:00.000Z', 'run the build'),
      geminiMessage('g1', '2026-10-29T10:00:05.000Z', 'gemini-2.5-pro'),
      geminiMessage('g2', '2026-10-29T10:00:10.000Z', 'gemini-2.5-pro'),
      { id: 'a1', timestamp: '2026-10-29T10:00:15.000Z', type: 'assistant', content: 'no model recorded' },
    ]);

    expect(raw.endEvent!.data.totalTurns).toBe(3);
    expect(raw.deltas[0].models).toEqual(['gemini-2.5-pro', 'gemini-2.5-pro']);
  });

  // @case gemini_native_turns_models_TC_003
  it('counts the replies of a recorded tool-heavy chat: 3 prompts, 11 replies', async () => {
    const recorded = new URL('../../../../../tests/integration/metrics/fixtures/gemini/session-2025-12-01T21-45-5b959dae.json', import.meta.url);
    const raw = synthesizeRawSession('gemini', descriptor, await parseChat(fileURLToPath(recorded)));

    expect(raw.endEvent!.data.totalTurns).toBe(11);
    expect(raw.deltas[0].models).toHaveLength(11);
  });

  // @case gemini_native_turns_models_TC_004
  it.each([
    ['an empty chat', []],
    ['a chat of prompts only', [userMessage('u1', '2026-10-29T10:00:00.000Z', 'hello')]],
  ] as const)('still reports one turn and no models for %s', async (_label, messages) => {
    const raw = await synthesizeChat('json', [...messages]);

    expect(raw.deltas).toHaveLength(1);
    expect(raw.endEvent!.data.totalTurns).toBe(1);
    expect(raw.deltas[0].models).toEqual([]);
  });
});

describe('synthesizeRawSession — gemini times and project', () => {
  // @case gemini_native_times_project_TC_001
  it('spans the chat from its earliest to its latest message, wherever they sit in the file, and names no project', async () => {
    // A .json chat keeps the order it was written in, so the first and last listed
    // messages are not necessarily the earliest and the latest.
    const raw = await synthesizeChat('json', [
      userMessage('u1', '2026-10-29T10:00:20.000Z', 'listed first'),
      geminiMessage('g1', '2026-10-29T10:00:00.000Z', 'gemini-2.5-pro'),
      geminiMessage('g2', '2026-10-29T10:01:00.000Z', 'gemini-2.5-pro'),
      userMessage('u2', '2026-10-29T10:00:10.000Z', 'listed last'),
    ]);

    expect(raw.startEvent!.data.startTime).toBe(Date.parse('2026-10-29T10:00:00.000Z'));
    expect(raw.endEvent!.data.endTime).toBe(Date.parse('2026-10-29T10:01:00.000Z'));
    // parsed.metadata.projectPath is the chat FILE's path here, not a project: it must not become the cwd.
    expect(raw.startEvent!.data.workingDirectory).toBe('Unknown');
  });
});

describe('synthesizeRawSession — gemini title', () => {
  // @case gemini_native_title_TC_001
  it.each(['json', 'jsonl'] as const)('titles the session from the first prompt of a .%s chat', async (format) => {
    const raw = await synthesizeChat(format, ticketMessages);

    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'QA-BUG4 first prompt' }]);
  });

  // @case gemini_native_title_TC_002
  it('titles a chat that holds a prompt and no reply, as one turn with no models', async () => {
    const raw = await synthesizeChat('json', [userMessage('u1', '2026-10-29T10:00:00.000Z', 'only a prompt')]);

    expect(raw.endEvent!.data.totalTurns).toBe(1);
    expect(raw.deltas[0].models).toEqual([]);
    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'only a prompt' }]);
  });

  // @case gemini_native_title_TC_003
  it('takes the first prompt that has text: skips an empty one and one that is only session context', async () => {
    const raw = await synthesizeChat('json', [
      userMessage('u1', '2026-10-29T10:00:00.000Z', ''),
      userMessage('u2', '2026-10-29T10:00:01.000Z', '<session_context>\nthe injected context\n</session_context>'),
      userMessage('u3', '2026-10-29T10:00:02.000Z', [{ text: 'a' }, { text: 'b' }]),
      userMessage('u4', '2026-10-29T10:00:03.000Z', 'a later prompt'),
    ]);

    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'a\nb' }]);
  });

  // @case gemini_native_title_TC_004
  it('has no title when the chat holds no prompt', async () => {
    const raw = await synthesizeChat('json', [geminiMessage('g1', '2026-10-29T10:00:00.000Z', 'gemini-2.5-pro')]);

    expect(raw.deltas[0].userPrompts).toBeUndefined();
  });
});
