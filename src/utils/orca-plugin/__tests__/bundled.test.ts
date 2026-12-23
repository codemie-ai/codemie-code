/** @group unit */
import { describe, expect, it } from 'vitest';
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
