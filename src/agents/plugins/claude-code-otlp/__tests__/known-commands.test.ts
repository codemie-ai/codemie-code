import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { isKnownCommand, recordKnownCommand } from '../known-commands.js';

let codemieHome: string;
let fakeHome: string;
let project: string;
let realHome: string | undefined;
let realUserProfile: string | undefined;

const learnedDir = (): string => join(codemieHome, 'analytics', 'state', 'known-commands');

beforeEach(() => {
  codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'claude-home-'));
  project = mkdtempSync(join(tmpdir(), 'claude-project-'));
  process.env.CODEMIE_HOME = codemieHome;
  realHome = process.env.HOME;
  realUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(async () => {
  delete process.env.CODEMIE_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
  await logger.close();
  for (const dir of [codemieHome, fakeHome, project]) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  }
});

describe('isKnownCommand', () => {
  it.each(['acme-bank', 'tmp', 'acme.bank', 'etc'])('does not count %j, which nothing makes a command', async (name) => {
    expect(await isKnownCommand(name, project)).toBe(false);
  });

  const installPlugins = (claudeDir: string, keys: string[]): void => {
    mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
    writeFileSync(
      join(claudeDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: Object.fromEntries(keys.map((key) => [key, [{ scope: 'user' }]])) })
    );
  };

  it.each(['mcp__server__prompt', 'MCP__Server__Prompt'])('counts the MCP prompt %j without looking anywhere', async (name) => {
    expect(await isKnownCommand(name, undefined)).toBe(true);
  });

  it('counts a namespaced command of an installed plugin, whatever the marketplace', async () => {
    installPlugins(join(fakeHome, '.claude'), ['sdlc-factory@sdlc-factory', 'superpowers@claude-plugins-official']);

    expect(await isKnownCommand('sdlc-factory:sdlc-standard', undefined)).toBe(true);
    expect(await isKnownCommand('Superpowers:brainstorming', project)).toBe(true);
    expect(await isKnownCommand('other-plugin:cmd', project)).toBe(false);
  });

  it('reads the installed plugins from CLAUDE_CONFIG_DIR when it is set', async () => {
    const configDir = join(fakeHome, 'claude-config');
    installPlugins(configDir, ['team-plugin@team']);

    expect(await isKnownCommand('team-plugin:deploy', project)).toBe(false);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    expect(await isKnownCommand('team-plugin:deploy', project)).toBe(true);
  });

  it.each(['acme-bank.internal:8443', '10.0.0.1:8080', 'localhost:3000', 'acme-bank:prod', 'db:5432:main', 'plugin:'])(
    'does not count %j, a host, an address or a pair no installed or seen plugin owns',
    async (name) => {
      installPlugins(join(fakeHome, '.claude'), ['sdlc-factory@sdlc-factory']);

      expect(await isKnownCommand(name, project)).toBe(false);
    }
  );

  it('does not count a host whose first part names an installed plugin but has a dotted or numeric part', async () => {
    installPlugins(join(fakeHome, '.claude'), ['acme@internal']);

    expect(await isKnownCommand('acme:8443', project)).toBe(false);
    expect(await isKnownCommand('acme.internal:8443', project)).toBe(false);
    expect(await isKnownCommand('acme:deploy', project)).toBe(true);
  });

  it('fails closed on an unreadable installed plugins file', async () => {
    mkdirSync(join(fakeHome, '.claude', 'plugins'), { recursive: true });
    writeFileSync(join(fakeHome, '.claude', 'plugins', 'installed_plugins.json'), '{ not json');

    expect(await isKnownCommand('sdlc-factory:sdlc-standard', project)).toBe(false);
  });

  it.each(['simplify', 'Simplify', 'security-review', 'init'])('counts the bundled name %j, whatever its case', async (name) => {
    expect(await isKnownCommand(name, project)).toBe(true);
  });

  it('counts a command file in the project .claude/commands', async () => {
    mkdirSync(join(project, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(project, '.claude', 'commands', 'review-pr.md'), 'x');

    expect(await isKnownCommand('review-pr', project)).toBe(true);
    expect(await isKnownCommand('review-prs', project)).toBe(false);
  });

  it('counts a skill directory in the project .claude/skills', async () => {
    mkdirSync(join(project, '.claude', 'skills', 'my-skill'), { recursive: true });
    writeFileSync(join(project, '.claude', 'skills', 'my-skill', 'SKILL.md'), 'x');

    expect(await isKnownCommand('my-skill', project)).toBe(true);
  });

  it('does not count a skill directory with no SKILL.md', async () => {
    mkdirSync(join(project, '.claude', 'skills', 'empty-skill'), { recursive: true });

    expect(await isKnownCommand('empty-skill', project)).toBe(false);
  });

  it('walks up from a nested working directory', async () => {
    mkdirSync(join(project, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(project, '.claude', 'commands', 'review-pr.md'), 'x');
    const nested = join(project, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });

    expect(await isKnownCommand('review-pr', nested)).toBe(true);
  });

  it('counts a command in ~/.claude, with or without a working directory', async () => {
    mkdirSync(join(fakeHome, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(fakeHome, '.claude', 'commands', 'ship-it.md'), 'x');

    expect(await isKnownCommand('ship-it', project)).toBe(true);
    expect(await isKnownCommand('ship-it', undefined)).toBe(true);
    expect(await isKnownCommand('ship-it', '')).toBe(true);
  });

  it('looks in CLAUDE_CONFIG_DIR instead of ~/.claude when it is set', async () => {
    const configDir = join(fakeHome, 'claude-config');
    mkdirSync(join(configDir, 'skills', 'cfg-skill'), { recursive: true });
    writeFileSync(join(configDir, 'skills', 'cfg-skill', 'SKILL.md'), 'x');

    expect(await isKnownCommand('cfg-skill', project)).toBe(false);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    expect(await isKnownCommand('cfg-skill', project)).toBe(true);
  });

  it('does not count a directory where the command or skill file belongs', async () => {
    mkdirSync(join(project, '.claude', 'commands', 'review-pr.md'), { recursive: true });
    mkdirSync(join(project, '.claude', 'skills', 'my-skill', 'SKILL.md'), { recursive: true });

    expect(await isKnownCommand('review-pr', project)).toBe(false);
    expect(await isKnownCommand('my-skill', project)).toBe(false);
  });

  it('does not count a directory in place of a learned file', async () => {
    mkdirSync(join(learnedDir(), 'team-flow'), { recursive: true });

    expect(await isKnownCommand('team-flow', project)).toBe(false);
  });

  it('fails closed on a working directory that does not exist', async () => {
    expect(await isKnownCommand('review-pr', join(project, 'missing'))).toBe(false);
  });

  it.each(['', '/', '../x', 'a/b', '.hidden', 'x'.repeat(101)])('does not count the unsafe name %j', async (name) => {
    expect(await isKnownCommand(name, project)).toBe(false);
  });

  it('fails closed when the learned directory cannot be read', async () => {
    mkdirSync(join(codemieHome, 'analytics', 'state'), { recursive: true });
    writeFileSync(join(codemieHome, 'analytics', 'state', 'known-commands'), 'a file where a directory belongs');

    expect(await isKnownCommand('team-flow', project)).toBe(false);
  });
});

describe('recordKnownCommand', () => {
  it('makes an unseen command known, whatever the case of the later prompt', async () => {
    expect(await isKnownCommand('team-flow', project)).toBe(false);

    await recordKnownCommand('Team-Flow');

    expect(await isKnownCommand('team-flow', project)).toBe(true);
    expect(await isKnownCommand('TEAM-FLOW', project)).toBe(true);
  });

  it('stores an empty file named after the lower-cased command and nothing else', async () => {
    await recordKnownCommand('Team-Flow');

    expect(readdirSync(learnedDir())).toEqual(['team-flow']);
    expect(statSync(join(learnedDir(), 'team-flow')).size).toBe(0);
  });

  it('learns the short form of a namespaced plugin command, which is typed without its prefix', async () => {
    expect(await isKnownCommand('plug-skill', project)).toBe(false);

    await recordKnownCommand('demo-plugin:Plug-Skill');

    expect(readdirSync(learnedDir())).toEqual(['plug-skill']);
    expect(await isKnownCommand('plug-skill', project)).toBe(true);
  });

  it('learns the plugin of a namespaced expansion, so its other commands count too', async () => {
    expect(await isKnownCommand('local-plugin:cmd', project)).toBe(false);

    await recordKnownCommand('local-plugin:other');

    expect(readdirSync(join(codemieHome, 'analytics', 'state', 'known-plugins'))).toEqual(['local-plugin']);
    expect(await isKnownCommand('local-plugin:cmd', project)).toBe(true);
    expect(await isKnownCommand('local-plugin.internal:8443', project)).toBe(false);
  });

  it.each([undefined, null, 42, '', '../escape', '..', 'a/b', 'a\\b', '.hidden', 'plugin:', 'mcp__s__p', 'x:mcp__s__p', 'x'.repeat(101)])(
    'writes nothing for %j',
    async (name) => {
      await recordKnownCommand(name);

      expect(existsSync(learnedDir()) ? readdirSync(learnedDir()) : []).toEqual([]);
      expect(existsSync(join(codemieHome, 'analytics', 'escape'))).toBe(false);
    }
  );

  it.skipIf(process.platform === 'win32')('never throws when the state directory cannot be written', async () => {
    mkdirSync(join(codemieHome, 'analytics', 'state'), { recursive: true });
    chmodSync(join(codemieHome, 'analytics', 'state'), 0o500);
    try {
      await expect(recordKnownCommand('team-flow')).resolves.toBeUndefined();
    } finally {
      chmodSync(join(codemieHome, 'analytics', 'state'), 0o700);
    }
  });
});
