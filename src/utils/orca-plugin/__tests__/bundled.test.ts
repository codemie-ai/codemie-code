/** @group unit */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUNDLED_PLUGIN_DIR } from '../bundled.js';
import { PLUGIN_KEY } from '../state.js';

describe('BUNDLED_PLUGIN_DIR', () => {
  it('points at the shipped codemie plugin folder', () => {
    const manifest = JSON.parse(readFileSync(join(BUNDLED_PLUGIN_DIR, 'orca-plugin.json'), 'utf8'));
    expect(manifest.id).toBe('codemie');
    expect(PLUGIN_KEY).toBe(`local.${manifest.id}`);
  });
});

describe('PACKAGE_ROOT', () => {
  const KEY = Symbol.for('codemie.install-identity');

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  it('is the root of the code that runs, not the global package, when a version folder is active', async () => {
    const codeRoot = join('home', '.codemie', 'versions', '1.2.3', 'node_modules', '@codemieai', 'code');
    (globalThis as Record<symbol, unknown>)[KEY] = {
      stableEntry: join('global', 'bin', 'codemie.js'),
      globalRoot: 'global',
      codeRoot,
      version: '1.2.3',
      invokedAs: 'codemie',
    };
    vi.resetModules();
    const mod = await import('../bundled.js');

    expect(mod.PACKAGE_ROOT).toBe(codeRoot);
    expect(mod.BUNDLED_PLUGIN_DIR).toBe(join(codeRoot, 'orca-plugin', 'codemie'));
  });
});
