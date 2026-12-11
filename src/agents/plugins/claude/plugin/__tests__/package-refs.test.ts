/**
 * The published package is @codemieai/code; @codemieai/cli never existed on the registry.
 * Docs and source must not send users to the dead name again (the 2026-12-11 version-gate
 * incident cost real debugging time over exactly this mismatch). Historical CHANGELOG entries
 * are records of what was published at the time and are exempt.
 * @group unit
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const DEAD_PACKAGE = '@codemieai/cli';
/** This file names the dead package as its fixture; the scan excludes itself, nothing else. */
const SELF = fileURLToPath(import.meta.url);
/** Walk up from this test to the repository root (the directory holding package.json). */
function findRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    dir = dirname(dir);
  }
  throw new Error('repository root not found');
}
const ROOT = findRoot();
const SCAN_DIRS = ['src', 'docs'];
const SCAN_FILES = ['README.md', 'CONTRIBUTING.md'];
const EXEMPT = new Set(['CHANGELOG.md']);
const TEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.md', '.json', '.yml', '.yaml', '.sh', '.ps1']);

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else if (TEXT_EXTENSIONS.has(extname(entry)) && !EXEMPT.has(entry) && full !== SELF) {
      out.push(full);
    }
  }
  return out;
}

describe('published package name', () => {
  const offenders = SCAN_DIRS.filter((dir) => {
    try {
      statSync(join(ROOT, dir));
      return true;
    } catch {
      return false;
    }
  })
    .flatMap((dir) => collectFiles(join(ROOT, dir)))
    .concat(SCAN_FILES.map((file) => join(ROOT, file)).filter((file) => {
      try {
        statSync(file);
        return true;
      } catch {
        return false;
      }
    }))
    .filter((file) => readFileSync(file, 'utf-8').includes(DEAD_PACKAGE));

  it(`no live reference to ${DEAD_PACKAGE} (the package is @codemieai/code)`, () => {
    expect(offenders).toEqual([]);
  });
});