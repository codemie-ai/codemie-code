/**
 * Terminal switch plugin folder: write-once, hash-named, trusted before reuse.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/plugin-dir.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HELPER = join(REPO_ROOT, 'bin', 'claude-profile-plugin-dir.js');
const FILES = ['.claude-plugin/plugin.json', 'skills/switch-profile/SKILL.md', 'hooks/hooks.json'];

type Helper = {
  ensurePluginDir: (options?: { execPath?: string; hookPath?: string; beforeRename?: () => Promise<void> }) => Promise<string>;
  renderPlugin: (execPath: string, hookPath: string) => Record<string, string>;
};

describe.skipIf(process.platform === 'win32')('ensurePluginDir', () => {
  let home: string;
  let root: string;
  let saved: string | undefined;
  let helper: Helper;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'cmp-'));
    root = join(home, 'claude-switch-plugin');
    saved = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    helper = await import(HELPER);
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = saved;
    chmodSync(home, 0o700);
    rmSync(home, { recursive: true, force: true });
  });

  const snapshot = (dir: string) => FILES.map(file => {
    const info = statSync(join(dir, file));
    return [file, info.ino, info.mtimeMs, readFileSync(join(dir, file), 'utf8')];
  });
  const entries = () => readdirSync(root);

  it('creates <root>/<hash> with the three files and no temp folder', async () => {
    const dir = await helper.ensurePluginDir();
    expect(dir).toMatch(new RegExp('^' + root + '/[0-9a-f]{16}$'));
    expect(entries()).toEqual([dir.split('/').pop()]);
    for (const file of FILES) expect(existsSync(join(dir, file))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, FILES[0]), 'utf8')).name).toBe('codemie-cli');
  });

  it('leaves inode and mtimes unchanged on a second call', async () => {
    const dir = await helper.ensurePluginDir();
    const before = snapshot(dir);
    const dirInode = statSync(dir).ino;
    expect(await helper.ensurePluginDir()).toBe(dir);
    expect(snapshot(dir)).toEqual(before);
    expect(statSync(dir).ino).toBe(dirInode);
  });

  it('gives a different execPath or hookPath a new folder and leaves the old one byte-identical', async () => {
    const first = await helper.ensurePluginDir({ execPath: '/a/node', hookPath: '/a/hook.js' });
    const before = snapshot(first);
    const second = await helper.ensurePluginDir({ execPath: '/b/node', hookPath: '/a/hook.js' });
    const third = await helper.ensurePluginDir({ execPath: '/a/node', hookPath: '/b/hook.js' });
    expect(new Set([first, second, third]).size).toBe(3);
    expect(snapshot(first)).toEqual(before);
    expect(entries()).toHaveLength(3);
  });

  it('refuses an empty or incomplete content folder without rewriting it', async () => {
    const dir = await helper.ensurePluginDir();
    rmSync(join(dir, 'hooks', 'hooks.json'));
    await expect(helper.ensurePluginDir()).rejects.toThrow(/incomplete/);
    expect(existsSync(join(dir, 'hooks', 'hooks.json'))).toBe(false);
    rmSync(dir, { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    await expect(helper.ensurePluginDir()).rejects.toThrow(/incomplete/);
    expect(readdirSync(dir)).toEqual([]);
    expect(entries()).toEqual([dir.split('/').pop()]);
  });

  it('refuses a symlinked root', async () => {
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, root);
    await expect(helper.ensurePluginDir()).rejects.toThrow(/not a real directory/);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses a symlinked content folder', async () => {
    const dir = await helper.ensurePluginDir();
    const real = join(home, 'real');
    mkdirSync(real);
    rmSync(dir, { recursive: true });
    symlinkSync(real, dir);
    await expect(helper.ensurePluginDir()).rejects.toThrow(/not a real directory/);
  });

  it('refuses a group- or other-writable content folder', async () => {
    const dir = await helper.ensurePluginDir();
    chmodSync(dir, 0o770);
    await expect(helper.ensurePluginDir()).rejects.toThrow(/group or others can write/);
    chmodSync(dir, 0o707);
    await expect(helper.ensurePluginDir()).rejects.toThrow(/group or others can write/);
  });

  it.skipIf(process.getuid?.() === 0)('throws when the root cannot be created', async () => {
    chmodSync(home, 0o500);
    await expect(helper.ensurePluginDir()).rejects.toMatchObject({ unavailable: true });
    expect(existsSync(root)).toBe(false);
  });

  it('throws when a regular file takes the place of the root', async () => {
    writeFileSync(root, 'x');
    await expect(helper.ensurePluginDir()).rejects.toThrow(/not a real directory/);
  });

  it('returns the folder another launch published during the rename and removes its temp folder', async () => {
    const contents = helper.renderPlugin(process.execPath, join(REPO_ROOT, 'bin', 'claude-profile-hook.js'));
    const name = basename(await helper.ensurePluginDir()); // learn the hash, then start over
    rmSync(root, { recursive: true });
    const target = join(root, name);
    const dir = await helper.ensurePluginDir({
      beforeRename: async () => {
        // A competing launch publishes the same folder, content and all, after our presence check.
        expect(readdirSync(root).some(entry => entry.startsWith('.tmp-'))).toBe(true);
        for (const [file, text] of Object.entries(contents)) {
          mkdirSync(dirname(join(target, file)), { recursive: true, mode: 0o700 });
          writeFileSync(join(target, file), text);
        }
      },
    });
    expect(dir).toBe(target);
    expect(entries()).toEqual([name]);
  });

  it('lets 8 parallel calls end with one intact folder and no temp folder', async () => {
    const dirs = await Promise.all(Array.from({ length: 8 }, () => helper.ensurePluginDir()));
    expect(new Set(dirs).size).toBe(1);
    expect(entries()).toEqual([dirs[0].split('/').pop()]);
    for (const file of FILES) expect(existsSync(join(dirs[0], file))).toBe(true);
  });
});
