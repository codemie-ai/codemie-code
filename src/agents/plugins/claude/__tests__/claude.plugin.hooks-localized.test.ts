/**
 * Pins the Windows hook fix (PR #1040 row 4977846551): the shipped plugin has no `node "...mjs"` hook, so the
 * installed hooks.json holds only localized codemie commands on every platform, and the plugin version is past
 * the release that still carried the switch-hook.mjs group.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN = join(process.cwd(), 'src', 'agents', 'plugins', 'claude', 'plugin');
const BINARY = '"/opt/codemie/bin/codemie"';

vi.mock('@/utils/hook-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/hook-command.js')>()),
  resolveCodemieBinary: async () => BINARY,
}));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

interface HooksFile { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }

describe('installed plugin hooks', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let target: string;

  beforeEach(() => {
    target = mkdtempSync(join(tmpdir(), 'hooks-localized-'));
    cpSync(PLUGIN, target, { recursive: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    rmSync(target, { recursive: true, force: true });
  });

  it.each(['darwin', 'linux', 'win32'])('has no switch-hook.mjs and only localized codemie commands on %s', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform });
    const { ClaudePluginInstaller } = await import('../claude.plugin-installer.js');
    const installer = new ClaudePluginInstaller({ name: 'claude' } as never);
    await (installer as unknown as { localizeInstalledHooks(path: string): Promise<void> }).localizeInstalledHooks(target);

    const raw = readFileSync(join(target, 'hooks', 'hooks.json'), 'utf-8');
    expect(raw).not.toContain('switch-hook');
    expect(raw).not.toContain('CLAUDE_PLUGIN_ROOT');
    const commands = Object.values((JSON.parse(raw) as HooksFile).hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    expect(commands.length).toBeGreaterThan(0);
    const prefix = platform === 'win32' ? `& ${BINARY}` : BINARY;
    for (const command of commands) expect(command.startsWith(prefix)).toBe(true);
  });

  it('ships the script-free hooks as plugin version 1.0.37 or later and no longer ships the script', () => {
    const { version } = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf-8')) as { version: string };
    const [major, minor, patch] = version.split('.').map(Number);
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThan(1e6 + 36);
    expect(existsSync(join(PLUGIN, 'hooks', 'switch-hook.mjs'))).toBe(false);
  });
});
