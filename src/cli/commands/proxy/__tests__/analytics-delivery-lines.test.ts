/**
 * Which install the doctor treats as "this one" when it compares the hooks it finds with it.
 * @group unit
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const KEY = Symbol.for('codemie.install-identity');

describe('ownInstallDir', () => {
  let dir: string | undefined;

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('is the global package root, not the version folder the code runs from', async () => {
    dir = mkdtempSync(join(tmpdir(), 'own-install-'));
    const globalRoot = join(dir, 'global', 'node_modules', '@codemieai', 'code');
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(join(globalRoot, 'package.json'), '{"name":"@codemieai/code","version":"1.0.0"}');
    (globalThis as Record<symbol, unknown>)[KEY] = {
      stableEntry: join(globalRoot, 'bin', 'codemie.js'),
      globalRoot,
      codeRoot: join(dir, 'versions', '1.2.3', 'node_modules', '@codemieai', 'code'),
      version: '1.2.3',
      invokedAs: 'codemie',
    };
    vi.resetModules();
    const { ownInstallDir } = await import('../analytics-delivery-lines.js');

    expect(await ownInstallDir()).toBe(await realpath(globalRoot));
  });
});
