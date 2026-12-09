import path from 'path';
import type { SkillDetail } from 'codemie-sdk';
import {
  registerDirSkill,
  unregisterDirSkill,
  type SkillDirAgent,
  type SkillScope,
} from '@/cli/commands/skills/setup/generators/skill-dir-generator.js';

const GEMINI: SkillDirAgent = { label: 'Gemini', skillsDir: path.join('.gemini', 'skills') };

export function registerGeminiSkill(
  skill: SkillDetail,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<string> {
  return registerDirSkill(GEMINI, skill, scope, workingDir);
}

export function unregisterGeminiSkill(
  slug: string,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return unregisterDirSkill(GEMINI, slug, scope, workingDir);
}
