import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import dedent from 'dedent';
import type { SkillDetail } from 'codemie-sdk';
import { logger } from '@/utils/logger.js';
import { resolveSkillFolder } from '@/cli/commands/shared/skill-folder.js';

export type SkillScope = 'global' | 'local';

/**
 * An agent that reads `<skillsDir>/<slug>/SKILL.md` skills from the same
 * relative directory under the project root (local scope) and the home
 * directory (global scope).
 */
export interface SkillDirAgent {
  /** Agent name used in log messages. */
  label: string;
  /** Skills directory relative to the project root or the home directory. */
  skillsDir: string;
}

function resolveSkillsDir(agent: SkillDirAgent, scope: SkillScope, workingDir?: string): string {
  if (scope === 'local' && workingDir) {
    return path.join(workingDir, agent.skillsDir);
  }

  return path.join(os.homedir(), agent.skillsDir);
}

function generateSlug(skill: SkillDetail): string {
  const baseName = skill.name.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return baseName || skill.id.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function createSkillMetadata(skill: SkillDetail): string {
  const slug = generateSlug(skill);
  const description = skill.description || skill.name;

  return dedent`
    ---
    name: ${slug}
    description: ${description}
    ---
  `;
}

function createSkillContent(skill: SkillDetail): string {
  const metadata = createSkillMetadata(skill);
  const content = skill.content || `# ${skill.name}\n\n${skill.description || ''}`;

  return dedent`
    ${metadata}

    ${content}
  `;
}

export async function registerDirSkill(
  agent: SkillDirAgent,
  skill: SkillDetail,
  scope: SkillScope,
  workingDir?: string
): Promise<string> {
  const slug = generateSlug(skill);
  const skillDir = resolveSkillFolder(resolveSkillsDir(agent, scope, workingDir), slug);
  const skillFile = path.join(skillDir, 'SKILL.md');

  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(skillFile, createSkillContent(skill), 'utf-8');

  logger.debug(`Registered ${agent.label} skill`, { slug, skillFile });
  return slug;
}

export async function unregisterDirSkill(
  agent: SkillDirAgent,
  slug: string,
  scope: SkillScope,
  workingDir?: string
): Promise<void> {
  const skillDir = resolveSkillFolder(resolveSkillsDir(agent, scope, workingDir), slug);

  await fs.rm(skillDir, { recursive: true, force: true });
  logger.debug(`Unregistered ${agent.label} skill`, { slug, skillDir });
}
