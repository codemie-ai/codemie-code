import path from 'path';
import type { Assistant } from 'codemie-sdk';
import {
  registerDirAssistantSkill,
  unregisterDirAssistantSkill,
  type SkillDirAgent,
  type SkillScope,
} from '@/cli/commands/assistants/setup/generators/assistant-skill-dir-generator.js';

const AGY: SkillDirAgent = { label: 'Antigravity CLI', skillsDir: path.join('.agents', 'skills') };

export function registerAgyAssistantSkill(
  assistant: Assistant,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return registerDirAssistantSkill(AGY, assistant, scope, workingDir);
}

export function unregisterAgyAssistantSkill(
  slug: string,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return unregisterDirAssistantSkill(AGY, slug, scope, workingDir);
}
