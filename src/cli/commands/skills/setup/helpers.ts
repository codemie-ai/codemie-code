import chalk from 'chalk';
import type { SkillDetail, SkillListItem } from 'codemie-sdk';
import type { CodemieSkill } from '@/env/types.js';
import { logger } from '@/utils/logger.js';
import { RegistrationItemNotFoundError } from '@/utils/errors.js';
import { StorageScope } from '@/env/types.js';
import { registerClaudeSkill, unregisterClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { sanitizeToSlug } from '@/utils/slug.js';
import { skillSlugFor } from '@/utils/skill-registrations.js';
import { registerCodexSkill, unregisterCodexSkill } from '@/cli/commands/skills/setup/generators/codex-skill-generator.js';
import { registerGeminiSkill, unregisterGeminiSkill } from '@/cli/commands/skills/setup/generators/gemini-skill-generator.js';
import { registerAgySkill, unregisterAgySkill } from '@/cli/commands/skills/setup/generators/agy-skill-generator.js';
import { executeWithSpinner, executeWithSpinnerStrict, determineChanges as _determineChanges } from '@/cli/commands/shared/helpers.js';
import {
  targetsClaude,
  targetsCodex,
  targetsGemini,
  targetsAgy,
  type AgentSetupTarget,
} from '@/cli/commands/shared/agent-targets.js';

export { executeWithSpinner };

export interface RegistrationChanges {
  toRegister: SkillListItem[];
  toUnregister: CodemieSkill[];
}

export function determineChanges(
  selectedIds: string[],
  allSkills: SkillListItem[],
  registeredSkills: CodemieSkill[]
): RegistrationChanges {
  return _determineChanges(selectedIds, allSkills, registeredSkills);
}

export function resolveMissingSkills(
  missing: string[],
  registered: CodemieSkill[]
): CodemieSkill[] {
  const registeredById = new Map(registered.map(s => [s.id, s]));
  return missing.map(id => {
    const entry = registeredById.get(id);
    if (!entry) {
      throw new RegistrationItemNotFoundError('skill', id);
    }
    return entry;
  });
}

export async function unregisterSkill(
  skill: CodemieSkill,
  scope: StorageScope = StorageScope.GLOBAL,
  workingDir?: string,
  target: AgentSetupTarget = ['claude']
): Promise<void> {
  await executeWithSpinner(
    `Unregistering ${chalk.bold(skill.name)}...`,
    async () => {
      if (targetsClaude(target)) {
        await unregisterClaudeSkill(skillSlugFor(skill, 'claude'), scope, workingDir);
      }
      if (targetsCodex(target)) {
        await unregisterCodexSkill(skillSlugFor(skill, 'codex'), scope, workingDir);
      }
      if (targetsGemini(target)) {
        await unregisterGeminiSkill(skillSlugFor(skill, 'gemini'), scope, workingDir);
      }
      if (targetsAgy(target)) {
        await unregisterAgySkill(skillSlugFor(skill, 'agy'), scope, workingDir);
      }
    },
    `Unregistered ${chalk.bold(skill.name)} ${chalk.cyan(`/${skill.slug}`)}`,
    `Failed to unregister ${skill.name}`,
    (error) => logger.error('Skill removal failed', { error, skillId: skill.id, target })
  );
}

export async function registerSkill(
  skill: SkillDetail,
  scope: StorageScope = StorageScope.GLOBAL,
  workingDir?: string,
  target: AgentSetupTarget = ['claude']
): Promise<CodemieSkill> {

  const result = await executeWithSpinnerStrict(
    `Registering ${chalk.bold(skill.name)}...`,
    async () => {
      const slugs: NonNullable<CodemieSkill['targetSlugs']> = {};
      if (targetsClaude(target)) {
        slugs.claude = await registerClaudeSkill(skill, scope, workingDir);
      }
      if (targetsCodex(target)) {
        slugs.codex = await registerCodexSkill(skill, scope, workingDir);
      }
      if (targetsGemini(target)) {
        slugs.gemini = await registerGeminiSkill(skill, scope, workingDir);
      }
      if (targetsAgy(target)) {
        slugs.agy = await registerAgySkill(skill, scope, workingDir);
      }
      return slugs;
    },
    `Registered ${chalk.bold(skill.name)} ${chalk.cyan(`/${sanitizeToSlug(skill.name)}`)}`,
    `Failed to register ${skill.name}`,
    (error) => logger.error('Skill registration failed', { error, skillId: skill.id, target })
  );

  return {
    id: skill.id,
    name: skill.name,
    // The last writer's folder name, as before targetSlugs were recorded
    slug: Object.values(result).at(-1)!,
    description: skill.description,
    project: skill.project,
    registeredAt: new Date().toISOString(),
    agentTargets: target,
    targetSlugs: result,
  };
}
