/**
 * Cross-generator check: every generated assistant skill or subagent carries
 * the same long-message guidance. The Gemini and Antigravity generators are thin wrappers over
 * the shared skill-directory generator, so they are exercised here alongside the others.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Assistant } from 'codemie-sdk';
import * as fs from 'fs/promises';
import * as os from 'os';
import { registerGeminiAssistantSkill } from '../gemini-skill-generator.js';
import { registerAgyAssistantSkill } from '../agy-skill-generator.js';
import { registerDirAssistantSkill } from '../assistant-skill-dir-generator.js';
import { registerClaudeSkill } from '../claude-skill-generator.js';
import { registerCodexAssistantSkill } from '../codex-skill-generator.js';
import { createClaudeSubagentContent } from '../claude-agent-generator.js';

vi.mock('fs/promises');
vi.mock('os');
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ASSISTANT = {
  id: 'asst-123',
  name: 'Test Assistant',
  description: 'A test assistant',
  slug: 'test-assistant',
  project: 'test-project',
} as Assistant;

function lastWritten(): string {
  const calls = vi.mocked(fs.writeFile).mock.calls;
  return String(calls[calls.length - 1][1]);
}

const generators: Array<[string, () => Promise<string>]> = [
  ['gemini (wrapper)', async () => { await registerGeminiAssistantSkill(ASSISTANT); return lastWritten(); }],
  ['agy (wrapper)', async () => { await registerAgyAssistantSkill(ASSISTANT); return lastWritten(); }],
  [
    'shared skill-dir',
    async () => {
      await registerDirAssistantSkill({ label: 'Test Agent', skillsDir: '.test-agent/skills' }, ASSISTANT, 'global');
      return lastWritten();
    },
  ],
  ['claude skill', async () => { await registerClaudeSkill(ASSISTANT); return lastWritten(); }],
  ['codex skill', async () => { await registerCodexAssistantSkill(ASSISTANT); return lastWritten(); }],
  ['claude subagent', async () => createClaudeSubagentContent(ASSISTANT)],
];

describe('generated long-message guidance', () => {
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue('/home/testuser');
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.access).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe.each(generators)('%s', (_name, generate) => {
    it('states the 800-character threshold', async () => {
      expect(await generate()).toContain('longer than about 800 characters');
    });

    it('prefers --message-file and offers stdin (-) as the fallback', async () => {
      const content = await generate();
      expect(content).toContain('`--message-file` (first choice');
      expect(content).toMatch(/stdin \(`-`/);
    });

    it('explains a silent exit 137 or empty reply and points to --message-file', async () => {
      const content = await generate();
      expect(content).toContain('silent exit 137');
      expect(content).toContain('too long for argv; use `--message-file`');
    });

    it('forbids the draft-then-confirm pattern for state-changing calls', async () => {
      const content = await generate();
      expect(content).toContain('no draft-then-confirm turns');
      expect(content).toContain('Do not split the work into a "draft" turn');
    });

    it('shows a --message-file command example and keeps --file for attachments', async () => {
      const content = await generate();
      expect(content).toMatch(/codemie assistants chat "asst-123" --conversation-id "[^"]+" --message-file "<path>"/);
      expect(content).toContain('use `--file` for attachments');
    });
  });
});
