/**
 * Unit tests for the shared assistant skill-directory generator and the
 * Gemini CLI and Antigravity CLI assistant skill generators built on it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Assistant } from 'codemie-sdk';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { registerDirAssistantSkill, unregisterDirAssistantSkill } from '../assistant-skill-dir-generator.js';
import { registerGeminiAssistantSkill, unregisterGeminiAssistantSkill } from '../gemini-skill-generator.js';
import { registerAgyAssistantSkill, unregisterAgyAssistantSkill } from '../agy-skill-generator.js';

vi.mock('fs/promises');
vi.mock('os');
vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/utils/logger.js';
import { PathSecurityError } from '@/utils/errors.js';

const HOME_DIR = '/home/testuser';
const PROJECT_DIR = '/work/project';

function makeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: 'asst-123',
    name: 'Release Helper',
    slug: 'release-helper',
    description: 'Prepares release notes',
    ...overrides,
  } as Assistant;
}

function writtenContent(): string {
  return vi.mocked(fs.writeFile).mock.calls[0][1] as string;
}

describe('assistant-skill-dir-generator', () => {
  const agent = { label: 'Test Agent', skillsDir: path.join('.test-agent', 'skills') };

  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(HOME_DIR);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.rm).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('registerDirAssistantSkill', () => {
    it('writes SKILL.md under the agent skills directory in the home directory for global scope', async () => {
      await registerDirAssistantSkill(agent, makeAssistant(), 'global');

      const skillDir = path.join(HOME_DIR, '.test-agent', 'skills', 'release-helper');
      expect(fs.mkdir).toHaveBeenCalledWith(skillDir, { recursive: true });
      expect(fs.writeFile).toHaveBeenCalledWith(path.join(skillDir, 'SKILL.md'), expect.any(String), 'utf-8');
    });

    it('writes under the project directory for local scope', async () => {
      await registerDirAssistantSkill(agent, makeAssistant(), 'local', PROJECT_DIR);

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.test-agent', 'skills', 'release-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('derives the directory from the id when the assistant has no slug', async () => {
      await registerDirAssistantSkill(agent, makeAssistant({ slug: undefined, id: 'ASST_9' }), 'global');

      expect(fs.mkdir).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.test-agent', 'skills', 'asst-9'),
        { recursive: true }
      );
    });

    it('writes frontmatter and chat instructions for the assistant', async () => {
      await registerDirAssistantSkill(agent, makeAssistant(), 'global');

      const content = writtenContent();
      expect(content).toMatch(/^---\nname: release-helper\ndescription: Prepares release notes\n---\n/);
      expect(content).toContain('codemie assistants chat "asst-123" --conversation-id "$workflow_id" "message"');
      expect(content).toContain('--message-file');
    });

    it('names the agent session in the conversation-id guidance', async () => {
      await registerDirAssistantSkill(agent, makeAssistant(), 'global');

      expect(writtenContent()).toContain('every assistant invocation in your Test Agent session');
    });

    it('logs the registration with the agent label', async () => {
      await registerDirAssistantSkill(agent, makeAssistant(), 'global');

      expect(logger.debug).toHaveBeenCalledWith('Registered Test Agent assistant skill', expect.objectContaining({
        assistantId: 'asst-123',
        slug: 'release-helper',
      }));
    });
  });

  describe('unregisterDirAssistantSkill', () => {
    it('removes the skill directory for the given scope', async () => {
      await unregisterDirAssistantSkill(agent, 'release-helper', 'local', PROJECT_DIR);

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.test-agent', 'skills', 'release-helper'),
        { recursive: true, force: true }
      );
      expect(logger.debug).toHaveBeenCalledWith('Unregistered Test Agent assistant skill', expect.any(Object));
    });
  });

  describe('slugs that are not one folder name', () => {
    it.each(['../outside', 'a/b', '..'])('refuses to write a skill for slug %j', async (slug) => {
      await expect(registerDirAssistantSkill(agent, makeAssistant({ slug, id: '../asst' }), 'global')).rejects.toThrow(
        PathSecurityError,
      );
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it.each(['../outside', 'a/b', '..'])('refuses to remove the folder of slug %j', async (slug) => {
      await expect(unregisterDirAssistantSkill(agent, slug, 'local', PROJECT_DIR)).rejects.toThrow(PathSecurityError);
      expect(fs.rm).not.toHaveBeenCalled();
    });
  });

  describe('Gemini CLI assistant skills', () => {
    it('defaults to the global ~/.gemini/skills directory', async () => {
      await registerGeminiAssistantSkill(makeAssistant());

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.gemini', 'skills', 'release-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
      expect(logger.debug).toHaveBeenCalledWith('Registered Gemini assistant skill', expect.any(Object));
    });

    it('keeps the Gemini session wording', async () => {
      await registerGeminiAssistantSkill(makeAssistant());

      expect(writtenContent()).toContain('every assistant invocation in your Gemini session');
    });

    it('removes local skills from <project>/.gemini/skills', async () => {
      await unregisterGeminiAssistantSkill('release-helper', 'local', PROJECT_DIR);

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.gemini', 'skills', 'release-helper'),
        { recursive: true, force: true }
      );
      expect(logger.debug).toHaveBeenCalledWith('Unregistered Gemini assistant skill', expect.any(Object));
    });
  });

  describe('Antigravity CLI assistant skills', () => {
    it('defaults to the global ~/.agents/skills directory', async () => {
      await registerAgyAssistantSkill(makeAssistant());

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.agents', 'skills', 'release-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('writes local skills to <project>/.agents/skills', async () => {
      await registerAgyAssistantSkill(makeAssistant(), 'local', PROJECT_DIR);

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.agents', 'skills', 'release-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('names the Antigravity CLI session in the conversation-id guidance', async () => {
      await registerAgyAssistantSkill(makeAssistant());

      expect(writtenContent()).toContain('every assistant invocation in your Antigravity CLI session');
    });

    it('removes global skills from ~/.agents/skills by default', async () => {
      await unregisterAgyAssistantSkill('release-helper');

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.agents', 'skills', 'release-helper'),
        { recursive: true, force: true }
      );
    });
  });
});
