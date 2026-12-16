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
});

afterEach(async () => {
  delete process.env.CODEMIE_HOME;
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

  it.each(['sdlc-factory:sdlc-standard', 'plugin:cmd', 'mcp__server__prompt', 'MCP__Server__Prompt'])(
    'counts the namespaced or MCP name %j without looking anywhere',
    async (name) => {
      expect(await isKnownCommand(name, undefined)).toBe(true);
    }
  );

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

  it.each([undefined, null, 42, '', '../escape', '..', 'a/b', 'a\\b', '.hidden', 'sdlc-factory:x', 'mcp__s__p', 'x'.repeat(101)])(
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
