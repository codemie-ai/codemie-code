/**
 * Every launcher of `bin/` on a machine in the local analytics mode: the real entry, run in a child process with a
 * private CODEMIE_HOME and HOME, refuses before the agent starts — the refusal on stderr, exit 1, no proxy daemon brought
 * up; so does `codemie-claude` on a home whose sync settings do not load beside the local spool folder;
 * `codemie --task` and `codemie setup` on that home refuse the same way through the real `bin/codemie.js`, and a bare
 * `codemie-copilot --model` refuses before it asks for a model or saves one.
 * The same home without `local` goes past the check and fails later for its own reason.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedRunResult } from '../helpers/isolated-cli.js';
import { LAUNCHERS } from '../helpers/launchers.js';

// bin/codemie-claude.js imports ../dist: like the other `cli` integration tests this suite runs against a prebuilt dist.
const DIST_ENTRY = resolve('./dist/cli/launch-agent.js');
const COPILOT_ENTRY = resolve('./bin/codemie-copilot.js');

const TEST_TIMEOUT_MS = 60_000;
const SPAWN_TIMEOUT_MS = 25_000;

const LAUNCH_REFUSAL =
  'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first, then `codemie proxy connect`.';

const SETUP_REFUSAL =
  'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first.';

const SETTINGS = {
  git: { repoUrl: 'git@example.invalid:team/analytics.git' },
  format: 'json',
  includeExternal: 'never',
  at: '03:00',
};

let sandbox: string;
let claudeShimDir: string;

/** A `claude` executable first on PATH, so no real Claude Code runs. Node spawns it without a shell. */
function createClaudeShim(dir: string): string {
  const shimDir = realDir(dir);
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, join(shimDir, 'claude.exe'));
  } else {
    const script = join(shimDir, 'claude');
    writeFileSync(script, '#!/bin/sh\necho 9.9.9\n', 'utf-8');
    chmodSync(script, 0o755);
  }
  return shimDir;
}

function runCodemieClaude(codemieHome: string, userHome: string, cwd: string): IsolatedRunResult {
  return runLauncher('codemie-claude.js', codemieHome, userHome, cwd);
}

function runLauncher(file: string, codemieHome: string, userHome: string, cwd: string): IsolatedRunResult {
  return runIsolatedCli({ codemieHome, userHome }, ['hello'], {
    cwd,
    entry: resolve('./bin', file),
    pathPrefix: claudeShimDir,
    env: { CODEMIE_NO_PROMPTS: '1' },
    timeoutMs: SPAWN_TIMEOUT_MS,
  });
}

function homes(name: string): { codemieHome: string; userHome: string; project: string } {
  return {
    codemieHome: realDir(join(sandbox, name, 'codemie-home')),
    userHome: realDir(join(sandbox, name, 'user-home')),
    project: realDir(join(sandbox, name, 'project')),
  };
}

describe('a launch on a machine in the local analytics mode', () => {
  beforeAll(() => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error(`${DIST_ENTRY} not found: run \`npm run build\` before the cli integration tests.`);
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-launch-local-')));
    claudeShimDir = createClaudeShim(join(sandbox, 'claude-shim'));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it.each(LAUNCHERS.map(([file]) => file))('%s refuses the launch: the refusal on stderr, exit 1, no proxy daemon', (file) => {
    const { codemieHome, userHome, project } = homes(`local-${file}`);
    writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify({ ...SETTINGS, local: true }), 'utf-8');

    const result = runLauncher(file, codemieHome, userHome, project);

    expect(result.stderr, describeRun(result)).toContain(`✗ ${LAUNCH_REFUSAL}`);
    expectExit(result, 1);
    expect(existsSync(join(codemieHome, 'proxy-daemon.json'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('settings that do not load and the local spool folder → codemie-claude refuses: the text on stderr, exit 1, no proxy daemon', () => {
    const { codemieHome, userHome, project } = homes('unreadable-settings');
    writeFileSync(join(codemieHome, 'analytics-sync.json'), '{not json', 'utf-8');
    mkdirSync(join(codemieHome, 'analytics', 'spool'), { recursive: true });

    const result = runCodemieClaude(codemieHome, userHome, project);

    expect(result.stderr, describeRun(result)).toContain(
      `✗ The sync settings at ${join(codemieHome, 'analytics-sync.json')} cannot be read, and this machine runs the local ` +
        'analytics mode of `codemie analytics sync`. Mend or remove the file and run `codemie analytics sync install` again.'
    );
    expectExit(result, 1);
    expect(existsSync(join(codemieHome, 'proxy-daemon.json'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('codemie --task refuses the launch: the refusal on stderr, exit 1, no task failure, no proxy daemon', () => {
    const { codemieHome, userHome, project } = homes('local-task');
    writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify({ ...SETTINGS, local: true }), 'utf-8');

    const result = runIsolatedCli({ codemieHome, userHome }, ['--task', 'hello'], {
      cwd: project,
      env: { CODEMIE_NO_PROMPTS: '1' },
      timeoutMs: SPAWN_TIMEOUT_MS,
    });

    expect(result.stderr, describeRun(result)).toContain(`✗ ${LAUNCH_REFUSAL}`);
    expectExit(result, 1);
    expect(`${result.stdout}${result.stderr}`, describeRun(result)).not.toContain('Failed to run task:');
    expect(existsSync(join(codemieHome, 'proxy-daemon.json'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('codemie setup refuses: the refusal on stderr, exit 1, no CLI config written', () => {
    const { codemieHome, userHome, project } = homes('local-setup');
    writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify({ ...SETTINGS, local: true }), 'utf-8');

    const result = runIsolatedCli({ codemieHome, userHome }, ['setup'], {
      cwd: project,
      input: '',
      env: { CODEMIE_NO_PROMPTS: '1' },
      timeoutMs: SPAWN_TIMEOUT_MS,
    });

    expect(result.stderr, describeRun(result)).toContain(`✗ ${SETUP_REFUSAL}`);
    expectExit(result, 1);
    expect(existsSync(join(codemieHome, 'codemie-cli.config.json'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('codemie-copilot --model refuses: the refusal on stderr, exit 1, no model saved, no proxy daemon', () => {
    const { codemieHome, userHome, project } = homes('local-copilot-model');
    writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify({ ...SETTINGS, local: true }), 'utf-8');

    const result = runIsolatedCli({ codemieHome, userHome }, ['--model'], {
      cwd: project,
      entry: COPILOT_ENTRY,
      input: '',
      env: { CODEMIE_NO_PROMPTS: '1' },
      timeoutMs: SPAWN_TIMEOUT_MS,
    });

    expect(result.stderr, describeRun(result)).toContain(`✗ ${LAUNCH_REFUSAL}`);
    expectExit(result, 1);
    expect(existsSync(join(codemieHome, 'agents', 'copilot-cli', 'model.json'))).toBe(false);
    expect(existsSync(join(codemieHome, 'proxy-daemon.json'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('the same home without local goes past the check', () => {
    const { codemieHome, userHome, project } = homes('backend');
    writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify(SETTINGS), 'utf-8');

    const result = runCodemieClaude(codemieHome, userHome, project);

    expect(result.error, describeRun(result)).toBeUndefined();
    expect(`${result.stdout}${result.stderr}`, describeRun(result)).not.toContain(LAUNCH_REFUSAL);
    expect(`${result.stdout}${result.stderr}`, describeRun(result)).not.toContain('local analytics mode');
    // Past the check, the launch stops on the home's missing profile, as it does with no sync settings at all.
    expect(`${result.stdout}${result.stderr}`, describeRun(result)).toContain('Configuration incomplete');
  }, TEST_TIMEOUT_MS);
});
