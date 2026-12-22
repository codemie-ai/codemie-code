/**
 * What the launcher binaries do with their arguments: which launches the dispatcher takes over (the switch-profile
 * subcommand, and nothing it was not asked for), what a profile switch removes from a restart and keeps, how the
 * codemie-claude entry reports top-level errors, and which --resume / --input-format / --output-format the relay follows.
 * The relay follows the same --resume as the launcher: the last one, never one after `--`.
 * The same holds for --input-format and --output-format. Observed with the real Claude CLI (temp HOME,
 * fake API key, closed stdin): `--input-format text --input-format stream-json` is read as stream-json
 * (complains that stream-json needs output-format=stream-json), the reverse order as text; likewise
 * `--output-format stream-json --output-format text` is text. So Claude's own parser is last-wins.
 * The dispatch and override suites need no dist/ and run on every platform; the others spawn the built launcher.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/dispatch.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { built, makeHome, startRelay, streamArgs, until, type Relay } from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BIN = join(REPO_ROOT, 'bin', 'codemie-claude.js');
if (!built) console.warn('dispatch.test.ts: suites that spawn the launcher are skipped: run npm run build first');

/** Imports the launcher in-process against a throwaway home and makes stdin/stdout look like a TTY, undone afterwards. */
function inProcessLauncher() {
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
  return { handle: (args: string[]) => launcher.handleClaudeProfileSwitch('unused-entry', args) };
}

describe('launch dispatch', () => {
  const { handle } = inProcessLauncher();

  it.each([[['switch-profile', '--print']], [['--switchable']]])('leaves %j to Claude', async (args) => {
    await expect(handle(args)).resolves.toBe(false);
  });

  it('prints the usage of switch-profile --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(handle(['switch-profile', '--help'])).resolves.toBe(true);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Usage: /));
    } finally {
      log.mockRestore();
    }
  });

  it('refuses switch-profile without a profile name', async () => {
    const args = ['switch-profile', '123e4567-e89b-12d3-a456-426614174000'];
    await expect(handle(args)).rejects.toThrow(/^Usage: /);
  });
});

describe('launch override classification', () => {
  const { handle } = inProcessLauncher();
  let overrides: typeof import('../../../bin/claude-profile-overrides.js');
  let configOnly: typeof import('../../../src/agents/core/AgentCLI.js').CONFIG_ONLY_OPTIONS;

  beforeAll(async () => {
    overrides = await import('../../../bin/claude-profile-overrides.js');
    ({ CONFIG_ONLY_OPTIONS: configOnly } = await import('../../../src/agents/core/AgentCLI.js'));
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
    await expect(handle(args)).resolves.toBe(false);
  });
});

describe.skipIf(!built || process.platform === 'win32')('codemie-claude launcher errors', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cms-err-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // FORCE_COLOR together with NO_COLOR (as in a git hook) makes Node print a warning on stderr.
  const run = (bin: string, ...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEMIE_HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEMIE_DEBUG: '' };
    delete env.FORCE_COLOR;
    delete env.NO_COLOR;
    return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env });
  };

  it('prints the formatted error and writes it to the log file', () => {
    const result = run(BIN, 'switch-profile');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('❌ Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
    expect(result.stderr).toContain('System Information:');
    const logs = join(dir, 'logs');
    const logged = readdirSync(logs).map(file => readFileSync(join(logs, file), 'utf8')).join('');
    expect(logged).toContain('Failed to launch codemie-claude');
    expect(logged).toContain('Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
  });

  it('prints the plain error when dist/ cannot be imported', () => {
    // A copy of the bin with no dist/ next to it, and a launcher that throws a non-Error value.
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(binDir, 'claude-profile-switch.js'),
      "export async function handleClaudeProfileSwitch() { throw 'launch exploded'; }\n");
    copyFileSync(BIN, join(binDir, 'codemie-claude.js'));
    copyFileSync(join(dirname(BIN), 'handoff.js'), join(binDir, 'handoff.js'));

    const result = run(join(binDir, 'codemie-claude.js'));

    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('launch exploded');
  });
});

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

const stream = ['--input-format', 'stream-json', '--output-format', 'stream-json'];

describe.skipIf(!built || process.platform === 'win32')('resume id precedence', () => {
  it('opens the last --resume, not the first one with a saved selection', async () => {
    const { home, entry } = makeHome();
    const [first, last, fork] = [randomUUID(), randomUUID(), randomUUID()];
    const stateDir = join(home, 'claude-profile-switch');
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(join(stateDir, first + '.profile'), JSON.stringify({ profile: 'b', sessionId: fork }));
    const relay = startRelay({ home, entry, args: [...stream, '--resume', first, '--resume', last] });
    relays.push(relay);
    await relay.init();
    const argv = relay.starts()[0].argv.join(' ');
    expect(argv).not.toContain(fork);
    expect(argv).toContain(`--resume ${last}`);
    expect(argv).not.toContain('--profile');
  });

  it('ignores a resume id after --', async () => {
    const { home, entry } = makeHome();
    const relay = startRelay({ home, entry, args: [...stream, '--session-id', randomUUID(), '--', '--resume', 'x'] });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });

  it('dispatches by the last --input-format and --output-format', async () => {
    const { home, entry } = makeHome();
    const args = ['--input-format', 'text', '--input-format', 'stream-json',
      '--output-format', 'text', '--output-format', 'stream-json', '--session-id', randomUUID()];
    const relay = startRelay({ home, entry, args });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });

  it('does not relay when the last format is not stream-json', async () => {
    const { home, entry } = makeHome();
    const id = randomUUID();
    for (const args of [
      ['--input-format', 'stream-json', '--input-format', 'text', '--output-format', 'stream-json', '--session-id', id],
      ['--input-format', 'stream-json', '--output-format', 'stream-json', '--output-format', 'text', '--session-id', id],
    ]) {
      const relay = startRelay({ home, entry, args });
      relays.push(relay);
      await until(() => relay.child.exitCode !== null, 'the launcher to hand over to plain Claude');
      expect(relay.starts()).toHaveLength(0);
    }
  });

  it('ignores a format after --', async () => {
    const { home, entry } = makeHome();
    const relay = startRelay({ home, entry, args: [...streamArgs(randomUUID()), '--', '--input-format', 'text'] });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });
});
