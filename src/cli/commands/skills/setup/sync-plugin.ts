/**
 * Plugin Skills Sync
 *
 * Installs the Claude plugin bundle and copies each bundled skill's SKILL.md
 * to ~/.claude/skills/ with ${CLAUDE_PLUGIN_ROOT} resolved to the real path.
 * This mirrors what --plugin-dir does in the CLI path, making plugin skills
 * (e.g. msgraph) available when using the proxy.
 */

import { ClaudePluginInstaller } from '../../../../agents/plugins/claude/claude.plugin-installer.js';
import { writeBundledSkills } from '../../../../agents/plugins/claude/claude.skill-sync.js';
import { ClaudePluginMetadata } from '../../../../agents/plugins/claude/claude.plugin.js';
import { logger } from '../../../../utils/logger.js';

/**
 * Ensure the Claude plugin bundle is installed and sync its bundled skill files
 * to ~/.claude/skills/ so they are available without --plugin-dir.
 * Fire-and-forget — never throws.
 */
export async function syncPluginSkills(): Promise<void> {
  try {
    const installer = new ClaudePluginInstaller(ClaudePluginMetadata);
    const result = await installer.install();
    if (!result.success) {
      logger.debug('[plugin-skills-sync] Plugin install failed, skipping skill sync');
      return;
    }

    await writeBundledSkills(result.targetPath, { onlyExisting: false });
  } catch (error) {
    logger.debug('[plugin-skills-sync] Sync failed', { error });
  }
}
