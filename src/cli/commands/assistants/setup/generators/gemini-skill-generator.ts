import path from 'path';
import type { Assistant } from 'codemie-sdk';
import {
  registerDirAssistantSkill,
  unregisterDirAssistantSkill,
  type SkillDirAgent,
  type SkillScope,
} from '@/cli/commands/assistants/setup/generators/assistant-skill-dir-generator.js';

const GEMINI: SkillDirAgent = { label: 'Gemini', skillsDir: path.join('.gemini', 'skills') };

export function registerGeminiAssistantSkill(
  assistant: Assistant,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return registerDirAssistantSkill(GEMINI, assistant, scope, workingDir);
}

export function unregisterGeminiAssistantSkill(
  slug: string,
  scope: SkillScope = 'global',
  workingDir?: string
): Promise<void> {
  return unregisterDirAssistantSkill(GEMINI, slug, scope, workingDir);
}
