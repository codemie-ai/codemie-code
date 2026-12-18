/**
 * Claude Plugin Installer
 *
 * Handles automatic installation of Claude plugin to user's home directory
 * for SSO provider integration.
 *
 * Extends BaseExtensionInstaller to provide Claude-specific paths.
 * All installation logic is inherited from the base class.
 *
 * @module agents/plugins/claude/plugin-installer
 */

import { readFile, writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { BaseExtensionInstaller } from '../../core/extension/BaseExtensionInstaller.js';
import type { AgentMetadata } from '../../core/types.js';

/**
 * Re-export result type for backward compatibility
 */
export type { ExtensionInstallationResult as PluginInstallationResult } from '../../core/extension/BaseExtensionInstaller.js';

/**
 * Claude Plugin Installer
 *
 * Installs CodeMie plugin for Claude Code to enable session tracking,
 * metrics collection, and conversation sync.
 *
 * Reduces from 260 lines to ~40 lines by extending BaseExtensionInstaller.
 */
export class ClaudePluginInstaller extends BaseExtensionInstaller {
  protected override readonly hookHost = 'claude' as const;

  /**
   * Constructor
   * @param metadata - Agent metadata containing name, displayName, etc.
   */
  constructor(metadata: AgentMetadata) {
    super(metadata.name); // Pass agent name to parent
  }

  /**
   * Localizes the shared hook commands, then pins the switch hook to the node that runs this
   * CLI so it does not depend on `node` being on the PATH of Claude's hook shell (nvm, GUI terminals).
   * On Windows profile switching does not exist and PowerShell cannot run a quoted command, so the group is not installed there.
   */
  protected override async localizeInstalledHooks(targetPath: string): Promise<void> {
    await super.localizeInstalledHooks(targetPath);
    try {
      const hooksFile = join(targetPath, this.getHooksFileRelativePath());
      const parsed = JSON.parse(await readFile(hooksFile, 'utf-8')) as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>> };
      let changed = false;
      const prompt = parsed.hooks?.UserPromptSubmit;
      if (process.platform === 'win32' && parsed.hooks && prompt) {
        const kept = prompt.filter((group) => !(group.hooks ?? []).some((hook) => typeof hook.command === 'string' && hook.command.includes('switch-hook.mjs')));
        changed = kept.length !== prompt.length;
        parsed.hooks.UserPromptSubmit = kept;
      }
      for (const group of parsed.hooks?.UserPromptSubmit ?? []) {
        for (const hook of group.hooks ?? []) {
          const match = typeof hook.command === 'string' && /^(?:node|"[^"]*"|\S+) ("\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/switch-hook\.mjs")$/.exec(hook.command);
          if (!match) continue;
          const command = `"${process.execPath}" ${match[1]}`;
          if (command !== hook.command) {
            hook.command = command;
            changed = true;
          }
        }
      }
      if (changed) await writeFile(hooksFile, JSON.stringify(parsed, null, 2), 'utf-8');
    } catch {
      // Non-fatal: the bare `node` command stays in place.
    }
  }

  /**
   * Get the source plugin directory path
   * Works in both development and npm package contexts
   */
  protected getSourcePath(): string {
    const currentFile = fileURLToPath(import.meta.url);
    const claudePluginDir = dirname(currentFile);
    return join(claudePluginDir, 'plugin');
  }

  /**
   * Get the target installation directory
   * @returns ~/.codemie/claude-plugin
   */
  getTargetPath(): string {
    return join(homedir(), '.codemie', 'claude-plugin');
  }

  /**
   * Get the manifest file path (relative to base directory)
   * @returns .claude-plugin/plugin.json
   */
  protected getManifestPath(): string {
    return '.claude-plugin/plugin.json';
  }

  /**
   * Get list of critical files that must exist after installation
   * @returns Array of relative file paths
   */
  protected getCriticalFiles(): string[] {
    return ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'README.md'];
  }
}
