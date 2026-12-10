import { resolve } from 'node:path';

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
