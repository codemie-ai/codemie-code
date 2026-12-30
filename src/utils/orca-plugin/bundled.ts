/** Location of the Orca plugin shipped in this package. */
import { join, resolve } from 'path';
import { getDirname } from '@/utils/paths.js';

/** src/utils/orca-plugin and dist/utils/orca-plugin sit at the same depth under the package root. */
export const PACKAGE_ROOT = resolve(getDirname(import.meta.url), '..', '..', '..');

export const BUNDLED_PLUGIN_DIR = join(PACKAGE_ROOT, 'orca-plugin', 'codemie');
