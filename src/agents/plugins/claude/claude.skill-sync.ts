/**
 * Bundled skill files
 *
 * Writes each bundled skill's SKILL.md from the installed Claude plugin copy into ~/.claude/skills/, with
 * ${CLAUDE_PLUGIN_ROOT} replaced by the real plugin path. Only SKILL.md is written: nothing else of a skill is
 * copied, and nothing is ever deleted.
 *
 * @module agents/plugins/claude/skill-sync
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { logger } from '../../../utils/logger.js';

export interface WriteBundledSkillsOptions {
  /** Rewrite only SKILL.md files that already exist; never create a file or a folder. */
  onlyExisting: boolean;
  /** Where the skills are written (default `~/.claude/skills`). */
  skillsDir?: string;
}

/**
 * Write the bundled skills' SKILL.md files.
 *
 * @param pluginRoot - the installed plugin copy (its `skills/` folder is the source)
 * @returns the names of the skills written
 */
export async function writeBundledSkills(pluginRoot: string, options: WriteBundledSkillsOptions): Promise<string[]> {
  const sourceDir = path.join(pluginRoot, 'skills');
  try {
    await fs.access(sourceDir);
  } catch {
    return [];
  }

  const targetBase = options.skillsDir ?? path.join(os.homedir(), '.claude', 'skills');
  const resolvedBase = path.resolve(sourceDir);
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  const written: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.resolve(sourceDir, entry.name);
    if (!skillDir.startsWith(resolvedBase + path.sep)) continue;

    try {
      const targetDir = path.join(targetBase, entry.name);
      const targetFile = path.join(targetDir, 'SKILL.md');
      if (options.onlyExisting) await fs.access(targetFile);

      const content = (await fs.readFile(path.join(skillDir, 'SKILL.md'), 'utf-8')).replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
      await fs.mkdir(targetDir, { recursive: true });
      await fs.writeFile(targetFile, content, 'utf-8');
      written.push(entry.name);
      logger.debug(`[plugin-skills-sync] Synced plugin skill: ${entry.name}`);
    } catch {
      logger.debug(`[plugin-skills-sync] Skipping ${entry.name}`);
    }
  }
  return written;
}
