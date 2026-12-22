import { cpSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Copies the built package into `prefix` the way `npm install -g` lays it out, and returns the
 * package root. Only such an install checks for updates: `bin/codemie.js` run from the checkout
 * never does, so a test about the update check must run from here.
 *
 * Needs `npm run build` first (the copy is made from `dist/`).
 */
export function createGlobalInstall(prefix: string): string {
  const isWindows = process.platform === 'win32';
  const pkgDir = join(prefix, ...(isWindows ? [] : ['lib']), 'node_modules', '@codemieai', 'code');

  mkdirSync(join(pkgDir, 'src', 'utils'), { recursive: true });
  for (const entry of ['bin', 'dist', 'package.json']) {
    cpSync(join(REPO_ROOT, entry), join(pkgDir, entry), { recursive: true });
  }
  cpSync(join(REPO_ROOT, 'src', 'utils', 'tips.json'), join(pkgDir, 'src', 'utils', 'tips.json'));
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(pkgDir, 'node_modules'), 'junction');

  if (isWindows) {
    writeFileSync(join(prefix, 'codemie.cmd'), '');
  } else {
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    symlinkSync(join(pkgDir, 'bin', 'codemie.js'), join(prefix, 'bin', 'codemie'));
  }
  return pkgDir;
}
