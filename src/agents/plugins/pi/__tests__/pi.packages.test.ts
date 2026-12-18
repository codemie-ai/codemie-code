/**
 * Tests for the Pi package installer: which packages `installRequiredPiPackages` installs,
 * and that a package Pi already lists in its settings is skipped.
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = vi.fn();
let agentDir: string;

vi.mock('@/utils/exec.js', () => ({ exec }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('../pi.paths.js', () => ({ getUserPiAgentDir: () => agentDir }));

const { installRequiredPiPackages } = await import('../pi.packages.js');

const installedPackages = (): string[] =>
  exec.mock.calls.map(([command, args]) => {
    expect(command).toBe('pi');
    expect(args[0]).toBe('install');
    return args[1] as string;
  });

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'pi-packages-'));
  exec.mockReset();
  exec.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
});

afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

describe('installRequiredPiPackages', () => {
  // @case codemie-code-cli-support-opencode_TC_003
  it('installs superpowers and pi-subagents, and no MCP adapter, into an empty settings.json', async () => {
    writeFileSync(join(agentDir, 'settings.json'), '{}');

    await installRequiredPiPackages();

    // Pi has built-in MCP support, so the adapter package is not installed.
    expect(installedPackages()).toEqual(['git:github.com/obra/superpowers', 'npm:pi-subagents']);
  });

  // @case codemie-code-cli-support-opencode_TC_003
  it('skips a package already listed in settings.json', async () => {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:pi-subagents'] }));

    await installRequiredPiPackages();

    expect(installedPackages()).toEqual(['git:github.com/obra/superpowers']);
  });

  // @case codemie-code-cli-support-opencode_TC_003
  it('skips a package listed as a { source } object', async () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ packages: [{ source: 'git:github.com/obra/superpowers' }] }),
    );

    await installRequiredPiPackages();

    expect(installedPackages()).toEqual(['npm:pi-subagents']);
  });
});
