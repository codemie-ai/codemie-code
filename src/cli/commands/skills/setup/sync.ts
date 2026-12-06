/**
 * Skills Sync
 *
 * Silently re-fetches registered skills from the CodeMie platform
 * and updates their local SKILL.md files with the latest content.
 */

import type { SkillDetail } from 'codemie-sdk';
import { ConfigLoader } from '@/utils/config.js';
import { StorageScope } from '@/env/types.js';
import { getCodemieClient } from '@/utils/sdk-client.js';
import type { TargetAgent } from '@/cli/commands/shared/agent-targets.js';
import { registerClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { registerCodexSkill } from '@/cli/commands/skills/setup/generators/codex-skill-generator.js';
import { registerGeminiSkill } from '@/cli/commands/skills/setup/generators/gemini-skill-generator.js';
import { registerAgySkill } from '@/cli/commands/skills/setup/generators/agy-skill-generator.js';
import { logger } from '@/utils/logger.js';

type SkillWriter = (skill: SkillDetail, scope: StorageScope, workingDir?: string) => Promise<string>;

const SKILL_WRITERS: Record<TargetAgent, SkillWriter> = {
	claude: registerClaudeSkill,
	codex: registerCodexSkill,
	gemini: registerGeminiSkill,
	agy: registerAgySkill,
};

// Skills registered before agent targets were recorded were written for Claude Code only.
const LEGACY_SKILL_TARGETS: readonly TargetAgent[] = ['claude'];

/**
 * Sync all registered skills with the latest content from the platform.
 * Rewrites each skill for every agent it was registered for, in its scope:
 * global skills under the home directory, local skills under cwd.
 * Runs silently — errors are logged but never surfaced to the user.
 */
export async function syncRegisteredSkills(profileName?: string, cwd?: string): Promise<void> {
	const workingDir = cwd ?? process.cwd();
	try {
		const [globalSkills, localSkills] = await Promise.all([
			ConfigLoader.loadSkillsByScope(StorageScope.GLOBAL, workingDir, profileName ?? 'default').catch(() => []),
			ConfigLoader.loadSkillsByScope(StorageScope.LOCAL, workingDir, profileName ?? 'default').catch(() => []),
		]);

		const allSkills = [
			...globalSkills.map(s => ({ skill: s, scope: StorageScope.GLOBAL })),
			...localSkills.map(s => ({ skill: s, scope: StorageScope.LOCAL })),
		];

		if (allSkills.length === 0) {
			return;
		}

		const client = await getCodemieClient();

		for (const { skill, scope } of allSkills) {
			try {
				const detail = await client.skills.get(skill.id);
				const skillWorkingDir = scope === StorageScope.LOCAL ? workingDir : undefined;
				for (const target of skill.agentTargets ?? LEGACY_SKILL_TARGETS) {
					await SKILL_WRITERS[target](detail, scope, skillWorkingDir);
				}
				logger.debug(`[skills-sync] Synced skill: ${skill.name} (${scope})`);
			} catch (error) {
				logger.debug(`[skills-sync] Failed to sync skill ${skill.name}`, { error });
			}
		}
	} catch (error) {
		logger.debug('[skills-sync] Sync failed', { error });
	}
}
