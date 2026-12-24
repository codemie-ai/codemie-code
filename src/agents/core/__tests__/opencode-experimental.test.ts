import { describe, it, expect } from 'vitest';
import { normalizeDepth, resolveExperimental, type LayerConfig } from '../opencode-user-config.js';

const layer = (l: LayerConfig['layer'], config: Record<string, unknown>): LayerConfig => ({ layer: l, source: l, config });

describe('normalizeDepth', () => {
  it.each([
    [undefined, 2, undefined],
    [0, 2, 0],
    [1, 2, 1],
    [2, 2, undefined],
    [5, 5, undefined],
    [-1, 2, undefined],
    ['two', 2, undefined],
    [1.5, 2, undefined],
    ['{env:DEPTH}', 2, undefined]
  ])('%j -> %i', (input, depth, raisedFrom) => {
    const r = normalizeDepth(input);
    expect(r.depth).toBe(depth);
    expect(r.raisedFrom).toBe(raisedFrom);
  });
});

describe('resolveExperimental', () => {
  it.each([null, true, 'on', 5, ['x']])('a non-object experimental (%j) in the top layer contributes no options and falls back to depth 2', (bad) => {
    const r = resolveExperimental([
      layer('global', { experimental: { foo: true, subagent_depth: 4 } }),
      layer('inline', { experimental: bad })
    ]);
    expect(r.experimental).toEqual({ subagent_depth: 2 });
  });

  it("never lowers the user's own top-level depth (OpenCode 1.x spelling)", () => {
    const r = resolveExperimental([
      layer('envFile', { subagent_depth: 5 }),
      layer('inline', { experimental: { subagent_depth: 1 } })
    ]);
    expect(r).toEqual({ experimental: { subagent_depth: 5 } });
    expect(resolveExperimental([layer('envFile', { subagent_depth: 1 })])).toEqual({ experimental: { subagent_depth: 2 }, raisedFrom: undefined });
  });

  it('supplies depth 2 with no layers', () => {
    expect(resolveExperimental([])).toEqual({ experimental: { subagent_depth: 2 } });
  });

  it('retains other options and reports a raise', () => {
    const r = resolveExperimental([layer('project', { experimental: { foo: true, subagent_depth: 1 } })]);
    expect(r.experimental).toEqual({ foo: true, subagent_depth: 2 });
    expect(r.raisedFrom).toBe(1);
  });

  it('AC 8: global depth 5, project experimental without depth', () => {
    const r = resolveExperimental([
      layer('global', { experimental: { subagent_depth: 5 } }),
      layer('project', { experimental: { foo: 1 } })
    ]);
    expect(r.experimental.subagent_depth).toBe(2);
    expect(r.experimental.foo).toBe(1);
  });

  // Mirrors the fixtures run against a real OpenCode 2.2.5: with `experimental` replaced by the highest block,
  // OpenCode applied depth 5 (global only), 3 (project depth 3 over global 5) and the default 1 (project
  // `experimental: {}` over global 5). We must pick the same block, then raise below-2 or missing depth to 2.
  it('picks the same block real OpenCode 2.2.5 applied in the shadowing fixtures', () => {
    const globalOnly = resolveExperimental([layer('global', { experimental: { subagent_depth: 5 } })]);
    expect(globalOnly.experimental.subagent_depth).toBe(5);

    const projectOverGlobal = resolveExperimental([
      layer('global', { experimental: { subagent_depth: 5 } }),
      layer('project', { experimental: { subagent_depth: 3 } })
    ]);
    expect(projectOverGlobal.experimental.subagent_depth).toBe(3);

    const emptyProjectOverGlobal = resolveExperimental([
      layer('global', { experimental: { subagent_depth: 5 } }),
      layer('project', { experimental: {} })
    ]);
    expect(emptyProjectOverGlobal.experimental.subagent_depth).toBe(2);
  });

  it('highest ranked layer wins', () => {
    const r = resolveExperimental([
      layer('global', { experimental: { subagent_depth: 3 } }),
      layer('inline', { experimental: { subagent_depth: 4 } })
    ]);
    expect(r.experimental.subagent_depth).toBe(4);
  });
});
