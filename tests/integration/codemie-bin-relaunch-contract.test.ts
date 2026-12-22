/**
 * Structure contract for the relaunch marker in bin/codemie.js (EPMCDME-19526).
 *
 * Updates now install in the background into their own version folder, so the launcher never
 * relaunches. For one release it still consumes the marker an older launcher sets on the child it
 * relaunches into this release. Neither is observable from a unit test, so the source is pinned.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'bin');
const launcher = readFileSync(join(BIN_DIR, 'codemie.js'), 'utf-8');
const relay = readFileSync(join(BIN_DIR, 'relaunch.js'), 'utf-8');

/** Source with comments removed, so prose cannot satisfy or break a structural assertion. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('bin/relaunch.js', () => {
  it('imports nothing and never dist/', () => {
    const body = code(relay);
    const specifiers = [...body.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)].map(m => m[1]);

    expect(specifiers).toEqual([]);
    expect(body).not.toContain('dist/');
    expect(body).not.toMatch(/\brequire\s*\(/);
  });

  it('no longer ships the relaunch relay', () => {
    expect(code(relay)).not.toMatch(/export\s+function\s+relaunch\b/);
  });
});

describe('bin/codemie.js update wiring', () => {
  const body = code(launcher);
  const check = body.indexOf('await checkAndPromptForUpdate()');

  it('imports only the marker from the relay', () => {
    expect(body).toMatch(/^import\s*\{\s*RELAUNCH_MARKER,\s*consumeRelaunchMarker\s*\}\s*from\s*'\.\/relaunch\.js';/m);
    expect(body).not.toMatch(/\brelaunch\s*\(/);
  });

  it('consumes the re-entry marker before the first dynamic import', () => {
    const consume = body.indexOf('consumeRelaunchMarker(');
    const firstDynamicImport = body.indexOf('import(');

    expect(consume).toBeGreaterThan(-1);
    expect(firstDynamicImport).toBeGreaterThan(-1);
    expect(consume).toBeLessThan(firstDynamicImport);
  });

  it('gates the update check on the marker so a relaunched child does not check again', () => {
    const gateStart = body.lastIndexOf('if (', check);

    expect(check).toBeGreaterThan(-1);
    expect(body.slice(gateStart, check)).toContain('!isRelaunched');
  });

  it('goes on with the command after the update check, without using a result from it', () => {
    const statementStart = body.lastIndexOf('\n', check);

    expect(body.slice(statementStart, check).trim()).toBe('');
    expect(body.indexOf('whatsnew.js')).toBeGreaterThan(check);
    expect(body.indexOf('cli/index.js')).toBeGreaterThan(check);
  });
});
