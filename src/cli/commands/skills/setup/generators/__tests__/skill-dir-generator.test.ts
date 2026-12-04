/**
 * Unit tests for the shared skill-directory generator and the Gemini CLI and
 * Antigravity CLI skill generators built on it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SkillDetail } from 'codemie-sdk';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { registerDirSkill, unregisterDirSkill } from '../skill-dir-generator.js';
import { registerGeminiSkill, unregisterGeminiSkill } from '../gemini-skill-generator.js';
import { registerAgySkill, unregisterAgySkill } from '../agy-skill-generator.js';
import { PathSecurityError } from '@/utils/errors.js';

vi.mock('fs/promises');
vi.mock('os');
vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/utils/logger.js';

const HOME_DIR = '/home/testuser';
const PROJECT_DIR = '/work/project';

function makeSkill(overrides: Partial<SkillDetail> = {}): SkillDetail {
  return {
    id: 'skill-123',
    name: 'Code Review Helper',
    description: 'Reviews pull requests',
    content: '# Code Review Helper\n\nReview the diff.',
    ...overrides,
  } as SkillDetail;
}

function writtenContent(): string {
  return vi.mocked(fs.writeFile).mock.calls[0][1] as string;
}

describe('skill-dir-generator', () => {
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(HOME_DIR);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.rm).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('registerDirSkill', () => {
    const agent = { label: 'Test Agent', skillsDir: path.join('.test-agent', 'skills') };

    it('writes SKILL.md under the agent skills directory in the home directory for global scope', async () => {
      const slug = await registerDirSkill(agent, makeSkill(), 'global');

      const skillDir = path.join(HOME_DIR, '.test-agent', 'skills', 'code-review-helper');
      expect(slug).toBe('code-review-helper');
      expect(fs.mkdir).toHaveBeenCalledWith(skillDir, { recursive: true });
      expect(fs.writeFile).toHaveBeenCalledWith(path.join(skillDir, 'SKILL.md'), expect.any(String), 'utf-8');
    });

    it('writes under the project directory for local scope', async () => {
      await registerDirSkill(agent, makeSkill(), 'local', PROJECT_DIR);

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.test-agent', 'skills', 'code-review-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('falls back to the home directory for local scope without a working directory', async () => {
      await registerDirSkill(agent, makeSkill(), 'local');

      expect(fs.mkdir).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.test-agent', 'skills', 'code-review-helper'),
        { recursive: true }
      );
    });

    it('writes frontmatter with the slug and description followed by the skill content', async () => {
      await registerDirSkill(agent, makeSkill(), 'global');

      expect(writtenContent()).toBe(
        '---\nname: code-review-helper\ndescription: Reviews pull requests\n---\n\n# Code Review Helper\n\nReview the diff.'
      );
    });

    it('builds the body from the name and description when the skill has no content', async () => {
      await registerDirSkill(agent, makeSkill({ content: '' }), 'global');

      expect(writtenContent()).toContain('# Code Review Helper\n\nReviews pull requests');
    });

    it('derives the slug from the id when the name has no slug characters', async () => {
      const slug = await registerDirSkill(agent, makeSkill({ name: '!!!', id: 'ID_42' }), 'global');

      expect(slug).toBe('id-42');
    });

    it('logs the registration with the agent label', async () => {
      await registerDirSkill(agent, makeSkill(), 'global');

      expect(logger.debug).toHaveBeenCalledWith('Registered Test Agent skill', expect.objectContaining({
        slug: 'code-review-helper',
      }));
    });
  });

  describe('unregisterDirSkill', () => {
    const agent = { label: 'Test Agent', skillsDir: path.join('.test-agent', 'skills') };

    it('removes the skill directory for the given scope', async () => {
      await unregisterDirSkill(agent, 'code-review-helper', 'local', PROJECT_DIR);

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.test-agent', 'skills', 'code-review-helper'),
        { recursive: true, force: true }
      );
      expect(logger.debug).toHaveBeenCalledWith('Unregistered Test Agent skill', expect.any(Object));
    });

    it.each(['../outside', 'a/b', '..'])('refuses to remove the folder of a saved slug %j', async (slug) => {
      await expect(unregisterDirSkill(agent, slug, 'local', PROJECT_DIR)).rejects.toThrow(PathSecurityError);
      expect(fs.rm).not.toHaveBeenCalled();
    });
  });

  describe('Gemini CLI skills', () => {
    it('defaults to the global ~/.gemini/skills directory', async () => {
      const slug = await registerGeminiSkill(makeSkill());

      expect(slug).toBe('code-review-helper');
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.gemini', 'skills', 'code-review-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
      expect(logger.debug).toHaveBeenCalledWith('Registered Gemini skill', expect.any(Object));
    });

    it('writes local skills to <project>/.gemini/skills', async () => {
      await registerGeminiSkill(makeSkill(), 'local', PROJECT_DIR);

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.gemini', 'skills', 'code-review-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('removes skills from ~/.gemini/skills by default', async () => {
      await unregisterGeminiSkill('code-review-helper');

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.gemini', 'skills', 'code-review-helper'),
        { recursive: true, force: true }
      );
      expect(logger.debug).toHaveBeenCalledWith('Unregistered Gemini skill', expect.any(Object));
    });
  });

  describe('Antigravity CLI skills', () => {
    it('defaults to the global ~/.agents/skills directory', async () => {
      const slug = await registerAgySkill(makeSkill());

      expect(slug).toBe('code-review-helper');
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(HOME_DIR, '.agents', 'skills', 'code-review-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('writes local skills to <project>/.agents/skills', async () => {
      await registerAgySkill(makeSkill(), 'local', PROJECT_DIR);

      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.agents', 'skills', 'code-review-helper', 'SKILL.md'),
        expect.any(String),
        'utf-8'
      );
    });

    it('writes the same SKILL.md content as Gemini CLI', async () => {
      await registerGeminiSkill(makeSkill());
      await registerAgySkill(makeSkill());

      const [geminiCall, agyCall] = vi.mocked(fs.writeFile).mock.calls;
      expect(agyCall[1]).toBe(geminiCall[1]);
    });

    it('removes local skills from <project>/.agents/skills', async () => {
      await unregisterAgySkill('code-review-helper', 'local', PROJECT_DIR);

      expect(fs.rm).toHaveBeenCalledWith(
        path.join(PROJECT_DIR, '.agents', 'skills', 'code-review-helper'),
        { recursive: true, force: true }
      );
    });
  });
});
