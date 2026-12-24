/**
 * The hook turns on Node's compile cache when this Node has one, in the CodeMie home, and never fails on it.
 * @group unit
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import module from 'node:module';
import { join } from 'node:path';
import { enableHookCompileCache } from '../hook-compile-cache.js';

type Mod = { enableCompileCache?: unknown };

describe('enableHookCompileCache', () => {
  // Node 20 has no module.enableCompileCache (22.1+), so the tests install a stand-in rather than spy on the real one.
  const had = Object.getOwnPropertyDescriptor(module, 'enableCompileCache');
  const install = (fn: unknown) => Object.defineProperty(module, 'enableCompileCache', { value: fn, configurable: true, writable: true });
  afterEach(() => {
    if (had) Object.defineProperty(module, 'enableCompileCache', had);
    else delete (module as Mod).enableCompileCache;
  });

  it('enables the cache under the CodeMie home', () => {
    const enable = vi.fn().mockReturnValue({});
    install(enable);
    enableHookCompileCache({ CODEMIE_HOME: '/tmp/home' });
    expect(enable).toHaveBeenCalledWith(join('/tmp/home', 'cache', 'node-compile'));
  });

  it('does nothing on a Node without the feature', () => {
    install(undefined);
    expect(() => enableHookCompileCache({})).not.toThrow();
  });

  it('ignores a failure', () => {
    install(() => {
      throw new Error('read-only file system');
    });
    expect(() => enableHookCompileCache({ CODEMIE_HOME: '/nonexistent' })).not.toThrow();
  });
});
