/**
 * The Orca plugin folder shipped inside the package, and a fingerprint of its content.
 */
import { createHash } from 'crypto';
import { readdir, readFile } from 'fs/promises';
import { join, resolve } from 'path';
import { getDirname } from '@/utils/paths.js';

/** src/utils/orca-plugin and dist/utils/orca-plugin sit at the same depth under the package root. */
export const PACKAGE_ROOT = resolve(getDirname(import.meta.url), '..', '..', '..');

export const BUNDLED_PLUGIN_DIR = join(PACKAGE_ROOT, 'orca-plugin', 'codemie-budget');

/** Relative file paths under `dir` ('/'-separated), sorted by code unit so the order is platform independent. */
async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(dir, rel)));
    else if (entry.isFile()) files.push(rel);
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** sha256 over the sorted relative paths and raw bytes of every file under `dir`. */
export async function fingerprintBundled(dir: string = BUNDLED_PLUGIN_DIR): Promise<string> {
  const hash = createHash('sha256');
  for (const rel of await listFiles(dir)) {
    const content = await readFile(join(dir, rel));
    // Length-prefixed fields keep (path, content) boundaries unambiguous.
    hash.update(`${Buffer.byteLength(rel)}:${rel}\n${content.length}:`);
    hash.update(content);
    hash.update('\n');
  }
  return hash.digest('hex');
}
