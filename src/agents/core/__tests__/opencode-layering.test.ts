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

  it('pins experimental as replace (documented in the ticket attachment)', () => {
    expect(EXPERIMENTAL_MODE).toBe('replace');
  });
});
