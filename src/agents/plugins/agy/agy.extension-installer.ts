/**
 * Antigravity CLI Extension Installer
 *
 * Installs the CodeMie hooks plugin into agy's plugin folder, which agy loads at
 * startup. All installation logic is inherited from BaseExtensionInstaller.
 *
 * @module agents/plugins/agy/extension-installer
 */

import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { BaseExtensionInstaller } from '../../core/extension/BaseExtensionInstaller.js';
import type { AgentMetadata } from '../../core/types.js';
import { getAgyCodemiePluginDir } from './agy.paths.js';

export class AgyExtensionInstaller extends BaseExtensionInstaller {
  constructor(metadata: AgentMetadata) {
    super(metadata.name);
  }

  protected getSourcePath(): string {
    return join(dirname(fileURLToPath(import.meta.url)), 'extension');
  }

  /** @returns ~/.gemini/config/plugins/codemie */
  getTargetPath(): string {
    return getAgyCodemiePluginDir();
  }

  protected getManifestPath(): string {
    return 'plugin.json';
  }

  protected getCriticalFiles(): string[] {
    return ['plugin.json', 'hooks.json', 'README.md'];
  }

  /** agy reads hooks.json from the plugin root; it ignores hooks/hooks.json. */
  protected override getHooksFileRelativePath(): string {
    return 'hooks.json';
  }
}
