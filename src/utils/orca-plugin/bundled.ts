/** Location of the Orca plugin shipped in this package. */
import { join } from 'path';
import { codeRoot } from '@/utils/install-identity.js';

/** The root of the package whose code runs: it holds the shipped plugin folder. */
export const PACKAGE_ROOT = codeRoot();

/** The plugin folder shipped in the package at `packageRoot`. */
export function bundledPluginDir(packageRoot: string): string {
  return join(packageRoot, 'orca-plugin', 'codemie');
}

export const BUNDLED_PLUGIN_DIR = bundledPluginDir(PACKAGE_ROOT);
