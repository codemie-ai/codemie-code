/**
 * The hook turns on Node's compile cache when this Node has one, in the CodeMie home, and never fails on it.
 * @group unit
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import module from 'node:module';
import { join } from 'node:path';
import { enableHookCompileCache } from '../hook-compile-cache.js';

describe('enableHookCompileCache', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enables the cache under the CodeMie home', () => {
    const enable = vi.spyOn(module as unknown as { enableCompileCache: (d?: string) => unknown }, 'enableCompileCache').mockReturnValue({});
    enableHookCompileCache({ CODEMIE_HOME: '/tmp/home' });
    expect(enable).toHaveBeenCalledWith(join('/tmp/home', 'cache', 'node-compile'));
  });

  it('does nothing on a Node without the feature', () => {
    const real = (module as { enableCompileCache?: unknown }).enableCompileCache;
    (module as { enableCompileCache?: unknown }).enableCompileCache = undefined;
    try {
      expect(() => enableHookCompileCache({})).not.toThrow();
    } finally {
      (module as { enableCompileCache?: unknown }).enableCompileCache = real;
    }
  });

  it('ignores a failure', () => {
    vi.spyOn(module as unknown as { enableCompileCache: () => unknown }, 'enableCompileCache').mockImplementation(() => {
      throw new Error('read-only file system');
    });
    expect(() => enableHookCompileCache({ CODEMIE_HOME: '/nonexistent' })).not.toThrow();
  });
});
