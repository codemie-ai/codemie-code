/**
 * The proxy daemon's entry must be the stable global one: a version folder is pruned, and the daemon outlives it.
 * @group unit
 */
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const KEY = Symbol.for('codemie.install-identity');
const globalRoot = resolve('global', 'lib', 'node_modules', '@codemieai', 'code');

describe('daemonEntry', () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  it('is bin/proxy-daemon.js of the global package while the code runs from a version folder', async () => {
    (globalThis as Record<symbol, unknown>)[KEY] = {
      stableEntry: join(globalRoot, 'bin', 'codemie.js'),
      globalRoot,
      codeRoot: resolve('home', '.codemie', 'versions', '1.2.3', 'node_modules', '@codemieai', 'code'),
      version: '1.2.3',
      invokedAs: 'codemie',
    };
    vi.resetModules();
    const { daemonEntry } = await import('../daemon-process.js');

    expect(daemonEntry()).toBe(join(globalRoot, 'bin', 'proxy-daemon.js'));
  });
});
