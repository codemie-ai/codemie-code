/**
 * Unit tests for the per-agent file checks of saved skill and assistant registrations.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { StorageScope, type CodemieAssistant, type CodemieSkill } from '@/env/types.js';
import { skillSlugFor, withInstalledAssistantTargets, withInstalledSkillTargets } from '../skill-registrations.js';

async function isSkillInstalled(skill: CodemieSkill, scope: StorageScope, workingDir: string): Promise<boolean> {
  return (await withInstalledSkillTargets(skill, scope, workingDir)) !== null;
}

async function isAssistantInstalled(assistant: CodemieAssistant, scope: StorageScope, workingDir: string): Promise<boolean> {
  return (await withInstalledAssistantTargets(assistant, scope, workingDir)) !== null;
}
import { redirectHomeDir } from '../../../tests/helpers/home-redirect.js';

function touch(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
}

function skillRecord(overrides: Partial<CodemieSkill>): CodemieSkill {
  return { id: 's-1', name: 'Code Review', slug: 'code-review', description: '', registeredAt: '2026-12-04T00:00:00Z', ...overrides };
}

function assistantRecord(overrides: Partial<CodemieAssistant>): CodemieAssistant {
  return { id: 'a-1', name: 'Release Helper', slug: 'release-helper', registeredAt: '2026-12-04T00:00:00Z', ...overrides };
}

describe('skill-registrations', () => {
  let project: string;
  let home: string;
  let restoreHome: () => void;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'codemie-reg-project-'));
    home = mkdtempSync(join(tmpdir(), 'codemie-reg-home-'));
    restoreHome = redirectHomeDir(home);
  });

  afterEach(() => {
    restoreHome();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  describe('withInstalledSkillTargets', () => {
    it.each([
      ['codex', join('.codex', 'skills')],
      ['gemini', join('.gemini', 'skills')],
      ['agy', join('.agents', 'skills')],
    ] as const)('finds a %s-only skill in its own skills folder', async (target, skillsDir) => {
      const skill = skillRecord({ agentTargets: [target] });
      touch(join(project, skillsDir, 'code-review', 'SKILL.md'));

      await expect(isSkillInstalled(skill, StorageScope.LOCAL, project)).resolves.toBe(true);
    });

    it('checks the Claude Code folder for a registration saved without targets', async () => {
      const skill = skillRecord({ slug: 'code-review-global' });
      touch(join(home, '.claude', 'skills', 'code-review-global', 'SKILL.md'));

      await expect(isSkillInstalled(skill, StorageScope.GLOBAL, project)).resolves.toBe(true);
    });

    it("finds Claude Code's own folder name for a mixed registration", async () => {
      const skill = skillRecord({
        agentTargets: ['claude', 'agy'],
        targetSlugs: { claude: 'code-review-global', agy: 'code-review' },
      });
      touch(join(home, '.claude', 'skills', 'code-review-global', 'SKILL.md'));

      await expect(isSkillInstalled(skill, StorageScope.GLOBAL, project)).resolves.toBe(true);
    });

    it("keeps a mixed registration saved before targetSlugs for the agents whose folders are there", async () => {
      const skill = skillRecord({ agentTargets: ['claude', 'agy'] });
      touch(join(home, '.agents', 'skills', 'code-review', 'SKILL.md'));

      await expect(withInstalledSkillTargets(skill, StorageScope.GLOBAL, project)).resolves.toEqual({ ...skill, agentTargets: ['agy'] });
    });

    it('returns a registration whose agents all have their files as it is', async () => {
      const skill = skillRecord({ slug: 'code-review-global' });
      touch(join(home, '.claude', 'skills', 'code-review-global', 'SKILL.md'));

      await expect(withInstalledSkillTargets(skill, StorageScope.GLOBAL, project)).resolves.toBe(skill);
    });

    it('finds a Claude Code folder named after a project with no Latin letters', async () => {
      const skill = skillRecord({ slug: 'code-review-项目-global' });
      touch(join(home, '.claude', 'skills', 'code-review-项目-global', 'SKILL.md'));

      await expect(isSkillInstalled(skill, StorageScope.GLOBAL, project)).resolves.toBe(true);
    });

    it('never looks outside the skills folder for a saved slug that is not one folder name', async () => {
      touch(join(project, '.agents', 'SKILL.md'));
      touch(join(project, '.claude', 'agents', 'outside.md'));

      await expect(isSkillInstalled(skillRecord({ agentTargets: ['agy'], slug: '..' }), StorageScope.LOCAL, project)).resolves.toBe(false);
      await expect(isAssistantInstalled(assistantRecord({ slug: '../agents/outside' }), StorageScope.LOCAL, project)).resolves.toBe(false);
    });

    it('reports a skill whose files are gone for every agent', async () => {
      const skill = skillRecord({ agentTargets: ['claude', 'agy'] });
      touch(join(home, '.agents', 'skills', 'code-review', 'SKILL.md'));

      await expect(isSkillInstalled(skill, StorageScope.LOCAL, project)).resolves.toBe(false);
    });
  });

  describe('skillSlugFor', () => {
    it("uses the target's own folder name and falls back to the slug", () => {
      const skill = skillRecord({ targetSlugs: { claude: 'code-review-local' } });

      expect(skillSlugFor(skill, 'claude')).toBe('code-review-local');
      expect(skillSlugFor(skill, 'agy')).toBe('code-review');
    });
  });

  describe('withInstalledAssistantTargets', () => {
    it('finds an agy assistant in .agents/skills, whatever its registration mode', async () => {
      const assistant = assistantRecord({ agentTargets: ['agy'], registrationMode: 'agent' });
      touch(join(project, '.agents', 'skills', 'release-helper', 'SKILL.md'));

      await expect(isAssistantInstalled(assistant, StorageScope.LOCAL, project)).resolves.toBe(true);
    });

    it('finds a Claude Code subagent, and a Claude Code skill in skill mode', async () => {
      touch(join(project, '.claude', 'agents', 'release-helper.md'));
      touch(join(project, '.claude', 'skills', 'other-helper', 'SKILL.md'));

      await expect(isAssistantInstalled(assistantRecord({}), StorageScope.LOCAL, project)).resolves.toBe(true);
      await expect(
        isAssistantInstalled(assistantRecord({ slug: 'other-helper', registrationMode: 'skill' }), StorageScope.LOCAL, project),
      ).resolves.toBe(true);
    });

    it('drops the agents whose files are gone', async () => {
      const assistant = assistantRecord({ agentTargets: ['claude', 'codex'] });
      touch(join(project, '.codex', 'skills', 'release-helper', 'SKILL.md'));

      await expect(withInstalledAssistantTargets(assistant, StorageScope.LOCAL, project)).resolves.toEqual({ ...assistant, agentTargets: ['codex'] });
    });

    it('reports an assistant whose files are gone', async () => {
      const assistant = assistantRecord({ agentTargets: ['codex', 'gemini'] });

      await expect(isAssistantInstalled(assistant, StorageScope.LOCAL, project)).resolves.toBe(false);
    });
  });
});
