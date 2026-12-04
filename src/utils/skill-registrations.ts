/**
 * Where `codemie setup skills` and `codemie setup assistants` leave their files for each agent,
 * so a saved registration can be checked against the disk (a user may have deleted the files).
 * The writers are the generators under src/cli/commands/{skills,assistants}/setup/generators/.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { StorageScope, type CodemieAssistant, type CodemieSkill, type RegistrationTarget } from '../env/types.js';
import { isSkillFolderName } from './skill-folder.js';

/** Registrations saved before their targets were recorded were written for Claude Code only. */
const LEGACY_TARGETS: readonly RegistrationTarget[] = ['claude'];

/** Each agent's skills folder, under the home folder (global scope) or the project (local scope). */
const SKILLS_DIRS: Record<RegistrationTarget, string> = {
  claude: path.join('.claude', 'skills'),
  codex: path.join('.codex', 'skills'),
  gemini: path.join('.gemini', 'skills'),
  agy: path.join('.agents', 'skills'),
};

export interface AgentRegistration {
  id: string;
  agentTargets?: RegistrationTarget[];
}

/** The agents a saved registration was written for. */
export function registrationTargetsOf(registration: { agentTargets?: RegistrationTarget[] }): RegistrationTarget[] {
  return registration.agentTargets ?? [...LEGACY_TARGETS];
}

/** The agents of `target` that already have the registration. */
export function sharedTargets(registration: AgentRegistration, target: RegistrationTarget[]): RegistrationTarget[] {
  const own = registrationTargetsOf(registration);
  return target.filter((agent) => own.includes(agent));
}

/** The registrations that at least one agent of `target` has. */
export function registeredFor<T extends AgentRegistration>(registrations: T[], target: RegistrationTarget[]): T[] {
  return registrations.filter((registration) => sharedTargets(registration, target).length > 0);
}

/** The folder name a target wrote for a skill. */
export function skillSlugFor(skill: CodemieSkill, target: RegistrationTarget): string {
  return skill.targetSlugs?.[target] ?? skill.slug;
}

function baseDirOf(scope: StorageScope, workingDir: string): string {
  return scope === StorageScope.GLOBAL ? os.homedir() : workingDir;
}

/** The SKILL.md a target wrote, or null when the saved slug is not one folder name (it names no file of ours). */
function skillFile(baseDir: string, target: RegistrationTarget, slug: string): string | null {
  return isSkillFolderName(slug) ? path.join(baseDir, SKILLS_DIRS[target], slug, 'SKILL.md') : null;
}

/** An assistant registered as a Claude Code subagent is one file; every other registration is a skill folder. */
function assistantFile(baseDir: string, target: RegistrationTarget, assistant: CodemieAssistant): string | null {
  if (target !== 'claude' || assistant.registrationMode === 'skill') {
    return skillFile(baseDir, target, assistant.slug);
  }
  return isSkillFolderName(assistant.slug) ? path.join(baseDir, '.claude', 'agents', `${assistant.slug}.md`) : null;
}

function exists(file: string | null): Promise<boolean> {
  return file === null ? Promise.resolve(false) : fs.access(file).then(() => true, () => false);
}

/**
 * The registration narrowed to the agents whose files are still on disk, or null when no agent
 * has them any more. A registration whose agents all have them is returned as it is.
 */
async function withInstalledTargets<T extends { agentTargets?: RegistrationTarget[] }>(
  registration: T,
  fileOf: (target: RegistrationTarget) => string | null,
): Promise<T | null> {
  const targets = registrationTargetsOf(registration);
  const found = await Promise.all(targets.map((target) => exists(fileOf(target))));
  const installed = targets.filter((_, index) => found[index]);
  if (installed.length === 0) return null;
  return installed.length === targets.length ? registration : { ...registration, agentTargets: installed };
}

/** The skill registration as far as its files are still on disk; null when they are gone for every agent. */
export function withInstalledSkillTargets(
  skill: CodemieSkill,
  scope: StorageScope,
  workingDir: string,
): Promise<CodemieSkill | null> {
  const baseDir = baseDirOf(scope, workingDir);
  return withInstalledTargets(skill, (target) => skillFile(baseDir, target, skillSlugFor(skill, target)));
}

/** The assistant registration as far as its files are still on disk; null when they are gone for every agent. */
export function withInstalledAssistantTargets(
  assistant: CodemieAssistant,
  scope: StorageScope,
  workingDir: string,
): Promise<CodemieAssistant | null> {
  const baseDir = baseDirOf(scope, workingDir);
  return withInstalledTargets(assistant, (target) => assistantFile(baseDir, target, assistant));
}
