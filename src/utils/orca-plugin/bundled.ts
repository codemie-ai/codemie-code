/** Location of the Orca plugin shipped in this package. */
import { join } from 'path';
import { codeRoot } from '@/utils/install-identity.js';

/** The root of the package whose code runs: it holds the shipped plugin folder. */
export const PACKAGE_ROOT = codeRoot();

export const BUNDLED_PLUGIN_DIR = join(PACKAGE_ROOT, 'orca-plugin', 'codemie');
