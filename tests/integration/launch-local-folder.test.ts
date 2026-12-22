/**
 * Nothing is refused on a machine whose background destination is the local folder: the real `codemie-claude` entry on
 * a profile that is not CodeMie's, and `codemie setup --help`, run in child processes with a private CODEMIE_HOME and
 * HOME and a stand-in `claude` first on PATH (no real Claude Code runs).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedRunResult } from '../helpers/isolated-cli.js';

// bin/codemie-claude.js imports ../dist: like the other `cli` integration tests this suite runs against a prebuilt dist.
const DIST_ENTRY = resolve('./dist/agents/core/AgentCLI.js');
const CLAUDE_ENTRY = resolve('./bin/codemie-claude.js');
const TEST_TIMEOUT_MS = 60_000;
const SPAWN_TIMEOUT_MS = 25_000;
const PROFILE = 'local-folder-test';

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

/** A home whose stored record is the local folder, with a complete profile of a provider that is not CodeMie's. */
function localFolderHome(name: string): { codemieHome: string; userHome: string; project: string } {
  const codemieHome = realDir(join(sandbox, name, 'codemie-home'));
  writeFileSync(join(codemieHome, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
  writeFileSync(
    join(codemieHome, 'codemie-cli.config.json'),
    JSON.stringify({
      version: 2,
      activeProfile: PROFILE,
      profiles: {
        [PROFILE]: { name: PROFILE, provider: 'litellm', baseUrl: 'http://127.0.0.1:9/local-folder-test', apiKey: 'test-key', model: 'claude-sonnet-4-5' },
      },
    })
  );
  return { codemieHome, userHome: realDir(join(sandbox, name, 'user-home')), project: realDir(join(sandbox, name, 'project')) };
}

const refused = (result: IsolatedRunResult): boolean => /local analytics|sync uninstall/i.test(`${result.stdout}${result.stderr}`);

describe('a machine with the local-folder record', () => {
  beforeAll(() => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error(`${DIST_ENTRY} not found: run \`npm run build\` before the cli integration tests.`);
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-folder-launch-')));
    claudeShimDir = createClaudeShim(join(sandbox, 'claude-shim'));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('codemie-claude on a profile that is not CodeMie\'s starts the agent: exit 0, no refusal', () => {
    const { codemieHome, userHome, project } = localFolderHome('claude');

    const result = runIsolatedCli({ codemieHome, userHome }, [], {
      cwd: project,
      entry: CLAUDE_ENTRY,
      pathPrefix: claudeShimDir,
      env: { CODEMIE_NO_PROMPTS: '1' },
      timeoutMs: SPAWN_TIMEOUT_MS,
    });

    expect(refused(result), describeRun(result)).toBe(false);
    expectExit(result, 0);
  }, TEST_TIMEOUT_MS);

  it('codemie setup --help prints its help: exit 0, no refusal', () => {
    const { codemieHome, userHome, project } = localFolderHome('setup');

    const result = runIsolatedCli({ codemieHome, userHome }, ['setup', '--help'], {
      cwd: project,
      env: { CODEMIE_NO_PROMPTS: '1' },
      timeoutMs: SPAWN_TIMEOUT_MS,
    });

    expect(result.stdout, describeRun(result)).toContain('Usage: codemie setup');
    expect(refused(result), describeRun(result)).toBe(false);
    expectExit(result, 0);
  }, TEST_TIMEOUT_MS);
});
