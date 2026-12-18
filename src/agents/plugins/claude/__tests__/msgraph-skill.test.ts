import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SCOPES } from '../../../../cli/commands/msgraph/auth/scopes.js';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..', 'plugin');
const skill = readFileSync(join(pluginRoot, 'skills', 'msgraph', 'SKILL.md'), 'utf-8');
const readme = readFileSync(join(pluginRoot, 'skills', 'msgraph', 'README.md'), 'utf-8');
const pluginJson = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf-8')) as { version: string };

describe('msgraph skill', () => {
  it('SKILL.md never mentions msgraph.js', () => {
    expect(skill).not.toContain('msgraph.js');
    expect(skill).not.toContain('scripts/');
    expect(skill).not.toContain('node ');
  });

  it('SKILL.md teaches codemie msgraph, the write routine and the missing-CLI answer', () => {
    expect(skill).toContain('codemie msgraph');
    expect(skill).toContain('--if-match');
    expect(skill).toContain('npm install -g @codemieai/code');
    expect(skill).toContain('command not found');
  });

  it('SKILL.md metadata.version is 1.0.0', () => {
    expect(skill).toMatch(/^\s+version: "1\.0\.0"$/m);
  });

  it('README names every default scope and no device code flow', () => {
    for (const scope of DEFAULT_SCOPES) expect(readme).toContain(scope);
    expect(readme.toLowerCase()).not.toContain('device code');
    expect(readme).not.toContain('msgraph.js');
  });

  it('plugin.json version is not the one that shipped the script', () => {
    expect(pluginJson.version).not.toBe('1.0.35');
  });
});
