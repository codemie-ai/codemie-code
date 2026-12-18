/**
 * Tests for the bundled skill re-sync
 *
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMetadata } from '../../../core/types.js';

const helper = vi.hoisted(() => ({ writeBundledSkills: vi.fn() }));

vi.mock('../claude.skill-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../claude.skill-sync.js')>();
  return { ...actual, writeBundledSkills: helper.writeBundledSkills };
});

const { writeBundledSkills: realWrite } = await vi.importActual<typeof import('../claude.skill-sync.js')>('../claude.skill-sync.js');
const { ClaudePluginInstaller } = await import('../claude.plugin-installer.js');
const { BaseExtensionInstaller } = await import('../../../core/extension/BaseExtensionInstaller.js');

const metadata: AgentMetadata = {
  name: 'claude',
  displayName: 'Claude Code',
  description: 'Test',
  npmPackage: '@anthropic-ai/claude-code',
  cliCommand: 'claude',
  envMapping: {},
  supportedProviders: ['ai-run-sso'],
  dataPaths: { home: '.claude' },
};

describe('writeBundledSkills', () => {
  let root: string;
  let pluginRoot: string;
  let skillsDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skill-sync-'));
    pluginRoot = join(root, 'plugin');
    skillsDir = join(root, 'claude-skills');
    await mkdir(join(pluginRoot, 'skills', 'msgraph'), { recursive: true });
    await writeFile(join(pluginRoot, 'skills', 'msgraph', 'SKILL.md'), '# New\ncodemie msgraph auth status ${CLAUDE_PLUGIN_ROOT}\n');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('rewrites an existing synced SKILL.md after an updated install', async () => {
    await mkdir(join(skillsDir, 'msgraph'), { recursive: true });
    await writeFile(join(skillsDir, 'msgraph', 'SKILL.md'), 'node /x/scripts/msgraph.js status');

    const written = await realWrite(pluginRoot, { onlyExisting: true, skillsDir });

    const text = await readFile(join(skillsDir, 'msgraph', 'SKILL.md'), 'utf-8');
    expect(written).toEqual(['msgraph']);
    expect(text).toContain('codemie msgraph auth status');
    expect(text).not.toContain('msgraph.js');
    expect(text).toContain(pluginRoot);
    expect(text).not.toContain('${CLAUDE_PLUGIN_ROOT}');
  });

  it('does not create a skill folder that is absent, and never a scripts folder', async () => {
    const written = await realWrite(pluginRoot, { onlyExisting: true, skillsDir });

    expect(written).toEqual([]);
    await expect(access(join(skillsDir, 'msgraph'))).rejects.toThrow();
    await expect(access(join(skillsDir, 'msgraph', 'scripts'))).rejects.toThrow();
  });

  it('keeps an unrelated file in the skill folder and deletes nothing', async () => {
    await mkdir(join(skillsDir, 'msgraph', 'scripts'), { recursive: true });
    await writeFile(join(skillsDir, 'msgraph', 'SKILL.md'), 'old');
    await writeFile(join(skillsDir, 'msgraph', 'notes.txt'), 'mine');
    await writeFile(join(skillsDir, 'msgraph', 'scripts', 'msgraph.js'), 'old script');

    await realWrite(pluginRoot, { onlyExisting: true, skillsDir });

    expect(await readFile(join(skillsDir, 'msgraph', 'notes.txt'), 'utf-8')).toBe('mine');
    expect((await readdir(join(skillsDir, 'msgraph'))).sort()).toEqual(['SKILL.md', 'notes.txt', 'scripts']);
    expect(await readFile(join(skillsDir, 'msgraph', 'scripts', 'msgraph.js'), 'utf-8')).toBe('old script');
  });

  it('creates the folder when onlyExisting is not set', async () => {
    const written = await realWrite(pluginRoot, { onlyExisting: false, skillsDir });

    expect(written).toEqual(['msgraph']);
    expect(await readdir(join(skillsDir, 'msgraph'))).toEqual(['SKILL.md']);
  });
});

describe('ClaudePluginInstaller.install', () => {
  beforeEach(() => {
    helper.writeBundledSkills.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['updated', 'copied'] as const)('re-syncs existing skills when the install %s the plugin', async (action) => {
    vi.spyOn(BaseExtensionInstaller.prototype, 'install').mockResolvedValue({ success: true, targetPath: '/t/plugin', action });

    const result = await new ClaudePluginInstaller(metadata).install();

    expect(result.action).toBe(action);
    expect(helper.writeBundledSkills).toHaveBeenCalledWith('/t/plugin', { onlyExisting: true });
  });

  it('does not touch skills when the plugin already exists', async () => {
    vi.spyOn(BaseExtensionInstaller.prototype, 'install').mockResolvedValue({ success: true, targetPath: '/t/plugin', action: 'already_exists' });

    await new ClaudePluginInstaller(metadata).install();

    expect(helper.writeBundledSkills).not.toHaveBeenCalled();
  });

  it('does not touch skills when the install failed', async () => {
    vi.spyOn(BaseExtensionInstaller.prototype, 'install').mockResolvedValue({ success: false, targetPath: '/t/plugin', action: 'failed' });

    await new ClaudePluginInstaller(metadata).install();

    expect(helper.writeBundledSkills).not.toHaveBeenCalled();
  });

  it('logs and swallows a failing helper', async () => {
    helper.writeBundledSkills.mockRejectedValue(new Error('boom'));
    vi.spyOn(BaseExtensionInstaller.prototype, 'install').mockResolvedValue({ success: true, targetPath: '/t/plugin', action: 'updated' });

    await expect(new ClaudePluginInstaller(metadata).install()).resolves.toMatchObject({ success: true });
  });
});
