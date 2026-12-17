/**
 * One classification of launch overrides: what a profile switch removes from a restart and what it keeps.
 * Needs no dist/ and runs on every platform.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/options.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('launch override classification', () => {
  let dir: string;
  let launcher: typeof import('../../../bin/claude-profile-switch.js');
  let overrides: typeof import('../../../bin/claude-profile-overrides.js');
  let configOnly: typeof import('../../../src/agents/core/AgentCLI.js').CONFIG_ONLY_OPTIONS;
  const ttyDescriptors: Array<[NodeJS.ReadStream | NodeJS.WriteStream, PropertyDescriptor | undefined]> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cmo-'));
    vi.stubEnv('CODEMIE_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    vi.stubEnv('CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', '');
    launcher = await import('../../../bin/claude-profile-switch.js');
    overrides = await import('../../../bin/claude-profile-overrides.js');
    ({ CONFIG_ONLY_OPTIONS: configOnly } = await import('../../../src/agents/core/AgentCLI.js'));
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

  it.each([
    ['--profile', 'profile'], ['--provider', 'provider'], ['--base-url', 'baseUrl'],
    ['--api-key', 'apiKey'], ['--jwt-token', 'jwtToken'], ['--model', 'model'],
  ])('removes %s in both spellings and names it', (flag, name) => {
    for (const spelling of [[flag, 'v'], [flag + '=v']]) {
      const result = overrides.splitOverrides(['--status', ...spelling, '-c']);
      expect(result.rest).toEqual(['--status', '-c']);
      expect([...result.named]).toEqual([name]);
    }
  });

  it.each([
    [['-m', 'v'], []],
    [['-mX'], []],
    [['-m=v'], []],
    [['-smX'], ['-s']],
    [['-sm', 'v'], ['-s']],
  ])('removes the short model spelling %j and keeps %j', (spelling, kept) => {
    const result = overrides.splitOverrides([...spelling, '-c']);
    expect(result.rest).toEqual([...kept, '-c']);
    expect([...result.named]).toEqual(['model']);
  });

  it.each([
    [['--timeout', '5']],
    [['--reasoning-effort', 'high']],
    [['--session-id', '123e4567-e89b-12d3-a456-426614174000']],
    [['--input-format', 'stream-json']],
  ])('keeps %j', (args) => {
    const result = overrides.splitOverrides(args);
    expect(result.rest).toEqual(args);
    expect(result.named.size).toBe(0);
  });

  it('leaves everything from -- untouched', () => {
    const tail = ['--', '--profile', 'p', '-mX', '--model=v'];
    const result = overrides.splitOverrides(['--profile', 'a', ...tail]);
    expect(result.rest).toEqual(tail);
    expect([...result.named]).toEqual(['profile']);
  });

  it('classifies every config-only option of AgentCLI as removed or kept, never both', () => {
    const removed = new Set(Object.values(overrides.SWITCH_REMOVED_OPTIONS));
    const kept: string[] = overrides.SWITCH_KEPT_OPTIONS;
    expect([...removed, ...kept]).toEqual(expect.arrayContaining(configOnly));
    expect(kept.filter((name) => removed.has(name))).toEqual([]);
  });

  it.each([[['-mfoo']], [['-sm', 'x']]])('does not make %j terminal-switchable', async (args) => {
    await expect(launcher.handleClaudeProfileSwitch('unused-entry', args)).resolves.toBe(false);
  });
});
