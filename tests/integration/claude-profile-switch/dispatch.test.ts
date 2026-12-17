/**
 * Which launches the dispatcher takes over: the switch-profile subcommand, and nothing it was not asked for.
 * Needs no dist/ and runs on every platform.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/dispatch.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('launch dispatch', () => {
  let dir: string;
  let launcher: typeof import('../../../bin/claude-profile-switch.js');
  const ttyDescriptors: Array<[NodeJS.ReadStream | NodeJS.WriteStream, PropertyDescriptor | undefined]> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cmd-'));
    vi.stubEnv('CODEMIE_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    vi.stubEnv('CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', '');
    launcher = await import('../../../bin/claude-profile-switch.js');
    for (const stream of [process.stdin, process.stdout]) {
      ttyDescriptors.push([stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')]);
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    }
  });

  afterAll(() => {
    for (const [stream, descriptor] of ttyDescriptors) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete (stream as { isTTY?: boolean }).isTTY;
    }
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([[['switch-profile', '--print']], [['--switchable']]])('leaves %j to Claude', async (args) => {
    await expect(launcher.handleClaudeProfileSwitch('unused-entry', args)).resolves.toBe(false);
  });

  it('prints the usage of switch-profile --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(launcher.handleClaudeProfileSwitch('unused-entry', ['switch-profile', '--help'])).resolves.toBe(true);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Usage: /));
    } finally {
      log.mockRestore();
    }
  });

  it('refuses switch-profile without a profile name', async () => {
    const args = ['switch-profile', '123e4567-e89b-12d3-a456-426614174000'];
    await expect(launcher.handleClaudeProfileSwitch('unused-entry', args)).rejects.toThrow(/^Usage: /);
  });
});
