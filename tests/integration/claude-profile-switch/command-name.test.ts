/**
 * Guards the single switch command name: the plugin name, the command file, the hook pattern and the launcher
 * constants must agree, and the command must not leak into the skills sync.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/command-name.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STREAM_COMMAND_NAME, TERMINAL_COMMAND_NAME } from '../../../bin/claude-profile-commands.js';
import { command } from '../../../bin/claude-profile-process.js';
import { SWITCH_PATTERN } from '../../../src/agents/plugins/claude/plugin/hooks/switch-hook.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PLUGIN = join(REPO_ROOT, 'src', 'agents', 'plugins', 'claude', 'plugin');

const installTarget = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../src/agents/plugins/claude/claude.plugin-installer.js', () => ({
  ClaudePluginInstaller: class {
    install = async () => ({ success: true, targetPath: installTarget.path });
  },
}));

describe('switch command name', () => {
  it('equals <plugin name>:<command file> derived from the plugin sources', () => {
    const { name } = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'));
    const commands = readdirSync(join(PLUGIN, 'commands')).filter(file => file.endsWith('.md') && file !== 'README.md');
    expect(commands).toContain('switch-profile.md');
    expect(name + ':' + 'switch-profile').toBe(TERMINAL_COMMAND_NAME);
    expect(existsSync(join(PLUGIN, 'commands', TERMINAL_COMMAND_NAME.split(':')[1] + '.md'))).toBe(true);
  });

  it('is one name for the stream launcher, the terminal launcher and the launcher command', () => {
    expect(STREAM_COMMAND_NAME).toBe(TERMINAL_COMMAND_NAME);
    expect(STREAM_COMMAND_NAME).toBe('codemie:switch-profile');
    expect(command.name).toBe(TERMINAL_COMMAND_NAME);
  });

  it('is accepted by the hook pattern, which ignores the unreleased hyphenated spelling', () => {
    expect(SWITCH_PATTERN.test('/' + STREAM_COMMAND_NAME)).toBe(true);
    expect(SWITCH_PATTERN.test('/codemie-switch-profile')).toBe(false);
    expect(SWITCH_PATTERN.exec('/' + TERMINAL_COMMAND_NAME + ' work')?.[1]).toBe('work');
    expect(SWITCH_PATTERN.test('/codemie:other')).toBe(false);
  });
});

describe('plugin skills sync', () => {
  let dir: string;
  let home: string | undefined;
  let profile: string | undefined;

  afterEach(() => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    if (profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = profile;
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads only skills/, so the switch command never becomes a synced skill', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cnm-'));
    installTarget.path = join(dir, 'plugin');
    cpSync(PLUGIN, installTarget.path, { recursive: true });
    home = process.env.HOME;
    profile = process.env.USERPROFILE;
    // homedir() reads HOME on POSIX and USERPROFILE on Windows.
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
    const { syncPluginSkills } = await import('../../../src/cli/commands/skills/setup/sync-plugin.js');
    await syncPluginSkills();
    const synced = readdirSync(join(dir, 'home', '.claude', 'skills'));
    expect(synced.length).toBeGreaterThan(0);
    expect(synced).not.toContain('switch-profile');
    expect(synced).not.toContain(TERMINAL_COMMAND_NAME);
    expect(existsSync(join(installTarget.path, 'skills', 'switch-profile'))).toBe(false);
  });
});
