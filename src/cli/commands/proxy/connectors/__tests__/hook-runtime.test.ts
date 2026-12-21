import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { localHookRuntime } from '../hook-runtime.js';

const RECORDED_NODE = resolve('recorded', 'bin', 'node');
const { resolveRecordedNode } = vi.hoisted(() => ({ resolveRecordedNode: vi.fn() }));
vi.mock('@/utils/recorded-node.js', () => ({ resolveRecordedNode }));

describe('localHookRuntime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('the Node the recorded-Node rule answers, and CODEMIE_HOME as an absolute folder when it is set', async () => {
    resolveRecordedNode.mockResolvedValue(RECORDED_NODE);
    vi.stubEnv('CODEMIE_HOME', 'relative-home');

    expect(await localHookRuntime()).toEqual({ node: RECORDED_NODE, env: { CODEMIE_HOME: resolve('relative-home') } });
  });

  it('no CODEMIE_HOME: no variable to set', async () => {
    resolveRecordedNode.mockResolvedValue(RECORDED_NODE);
    vi.stubEnv('CODEMIE_HOME', '');

    expect(await localHookRuntime()).toEqual({ node: RECORDED_NODE, env: {} });
  });
});

describe('cliEntryScript', () => {
  const KEY = Symbol.for('codemie.install-identity');
  const globalRoot = resolve('global', 'lib', 'node_modules', '@codemieai', 'code');

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  it('points at the stable global entry while the code runs from a version folder', async () => {
    (globalThis as Record<symbol, unknown>)[KEY] = {
      stableEntry: join(globalRoot, 'bin', 'codemie.js'),
      globalRoot,
      codeRoot: resolve('home', '.codemie', 'versions', '1.2.3', 'node_modules', '@codemieai', 'code'),
      version: '1.2.3',
      invokedAs: 'codemie',
    };
    vi.resetModules();
    const { cliEntryScript } = await import('../hook-runtime.js');

    expect(cliEntryScript()).toBe(join(globalRoot, 'bin', 'codemie.js'));
  });
});
