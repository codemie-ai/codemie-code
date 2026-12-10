import chalk from 'chalk';
import type { SkillDetail, SkillListItem } from 'codemie-sdk';
import type { CodemieSkill, RegistrationTarget } from '@/env/types.js';
import { logger } from '@/utils/logger.js';
import { RegistrationItemNotFoundError } from '@/utils/errors.js';
import { StorageScope } from '@/env/types.js';
import { registerClaudeSkill, unregisterClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { sanitizeToSlug } from '@/utils/slug.js';
import { registrationTargetsOf, skillSlugFor } from '@/utils/skill-registrations.js';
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
import { unionTargets, type RegistrationMerge } from '@/cli/commands/shared/registration-targets.js';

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
    // Claude Code's folder name when it is one of the agents: a CodeMie without targetSlugs reads
    // only `slug`, and only for Claude Code. Otherwise the last writer's, as before.
    slug: result.claude ?? Object.values(result).at(-1)!,
    description: skill.description,
    project: skill.project,
    registeredAt: new Date().toISOString(),
    agentTargets: target,
    targetSlugs: result,
  };
}

/** The folder name each agent of a skill registration wrote. */
function targetSlugsOf(skill: CodemieSkill, agents: RegistrationTarget[]): NonNullable<CodemieSkill['targetSlugs']> {
  return Object.fromEntries(agents.map((agent) => [agent, skillSlugFor(skill, agent)]));
}

/**
 * A skill registration's agents and the folder name each wrote. `slug` stays Claude Code's folder
 * name while Claude Code has the skill: a CodeMie without targetSlugs reads only `slug`.
 */
export const SKILL_REGISTRATION_MERGE: RegistrationMerge<CodemieSkill> = {
  add(previous, written) {
    const agentTargets = unionTargets(previous, written);
    const targetSlugs = { ...targetSlugsOf(previous, registrationTargetsOf(previous)), ...written.targetSlugs };
    return { ...written, slug: targetSlugs.claude ?? written.slug, agentTargets, targetSlugs };
  },
  remove(skill, agents) {
    const agentTargets = registrationTargetsOf(skill).filter((agent) => !agents.includes(agent));
    if (agentTargets.length === 0) return null;
    const targetSlugs = targetSlugsOf(skill, agentTargets);
    return { ...skill, slug: targetSlugs.claude ?? skill.slug, agentTargets, targetSlugs };
  },
};
