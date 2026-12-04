/**
 * Where `codemie setup skills` and `codemie setup assistants` leave their files for each agent,
 * so a saved registration can be checked against the disk (a user may have deleted the files).
 * The writers are the generators under src/cli/commands/{skills,assistants}/setup/generators/.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { StorageScope, type CodemieAssistant, type CodemieSkill, type RegistrationTarget } from '../env/types.js';

/** Registrations saved before their targets were recorded were written for Claude Code only. */
const LEGACY_TARGETS: readonly RegistrationTarget[] = ['claude'];

/** Each agent's skills folder, under the home folder (global scope) or the project (local scope). */
const SKILLS_DIRS: Record<RegistrationTarget, string> = {
  claude: path.join('.claude', 'skills'),
  codex: path.join('.codex', 'skills'),
  gemini: path.join('.gemini', 'skills'),
  agy: path.join('.agents', 'skills'),
};

/** The folder name a target wrote for a skill. */
export function skillSlugFor(skill: CodemieSkill, target: RegistrationTarget): string {
  return skill.targetSlugs?.[target] ?? skill.slug;
}

function baseDirOf(scope: StorageScope, workingDir: string): string {
  return scope === StorageScope.GLOBAL ? os.homedir() : workingDir;
}

function skillFile(baseDir: string, target: RegistrationTarget, slug: string): string {
  return path.join(baseDir, SKILLS_DIRS[target], slug, 'SKILL.md');
}

/** An assistant registered as a Claude Code subagent is one file; every other registration is a skill folder. */
function assistantFile(baseDir: string, target: RegistrationTarget, assistant: CodemieAssistant): string {
  return target === 'claude' && assistant.registrationMode !== 'skill'
    ? path.join(baseDir, '.claude', 'agents', `${assistant.slug}.md`)
    : skillFile(baseDir, target, assistant.slug);
}

async function anyExists(files: string[]): Promise<boolean> {
  const found = await Promise.all(files.map((file) => fs.access(file).then(() => true, () => false)));
  return found.includes(true);
}

/** Whether the files of a skill registration are still on disk for at least one of its agents. */
export function isSkillInstalled(skill: CodemieSkill, scope: StorageScope, workingDir: string): Promise<boolean> {
  const baseDir = baseDirOf(scope, workingDir);
  const targets = skill.agentTargets ?? LEGACY_TARGETS;
  return anyExists(targets.map((target) => skillFile(baseDir, target, skillSlugFor(skill, target))));
}

/** Whether the files of an assistant registration are still on disk for at least one of its agents. */
export function isAssistantInstalled(
  assistant: CodemieAssistant,
  scope: StorageScope,
  workingDir: string,
): Promise<boolean> {
  const baseDir = baseDirOf(scope, workingDir);
  const targets = assistant.agentTargets ?? LEGACY_TARGETS;
  return anyExists(targets.map((target) => assistantFile(baseDir, target, assistant)));
}
