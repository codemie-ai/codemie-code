import { describe, it, expect } from 'vitest';
import { EXPERIMENTAL_MODE, LAYER_ORDER } from '../opencode-layering.js';

describe('opencode-layering', () => {
  it('ranks inline highest', () => {
    expect(LAYER_ORDER[LAYER_ORDER.length - 1]).toBe('inline');
  });

  it('lists each layer exactly once', () => {
    const ids = ['global', 'configDir', 'envFile', 'project', 'dotOpencode', 'inline'];
    expect([...LAYER_ORDER].sort()).toEqual([...ids].sort());
    expect(new Set(LAYER_ORDER).size).toBe(LAYER_ORDER.length);
  });

  // Observed on a real OpenCode 2.2.5 build (see gate0-findings.md): global depth 5 plus a higher-ranked
  // project `experimental: {}` gave an effective depth of 1, not 5. The block replaces, it does not merge.
  it('pins experimental as replace (observed on OpenCode 2.2.5)', () => {
    expect(EXPERIMENTAL_MODE).toBe('replace');
  });
});
