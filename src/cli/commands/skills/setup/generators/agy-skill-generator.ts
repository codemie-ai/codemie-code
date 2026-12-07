import path from 'path';
import type { SkillDetail } from 'codemie-sdk';
import {
  registerDirSkill,
  unregisterDirSkill,
  type SkillDirAgent,
  type SkillScope,
} from '@/cli/commands/skills/setup/generators/skill-dir-generator.js';

const AGY: SkillDirAgent = { label: 'Antigravity CLI', skillsDir: path.join('.agents', 'skills') };

export function registerAgySkill(
  skill: SkillDetail,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<string> {
  return registerDirSkill(AGY, skill, scope, workingDir);
}

export function unregisterAgySkill(
  slug: string,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return unregisterDirSkill(AGY, slug, scope, workingDir);
}
