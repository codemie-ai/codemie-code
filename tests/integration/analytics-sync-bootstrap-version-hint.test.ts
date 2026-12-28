/**
 * The minimum-version hint of `codemie analytics sync bootstrap`, through the real CLI as a child process with a
 * private CODEMIE_HOME and HOME and a local bare git repository as the delivery target. The hint names the lead's own
 * CLI version as the developers' minimum, so a build is only correct once its package version has been raised past the
 * release that introduced the local folder; the unit tests of the hint use a made-up version and cannot see that.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { compareVersions } from '@/utils/version-utils.js';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';

// A git hook (lint-staged under pre-commit) exports GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, … which would point the
// git calls of this file, the test's own and the CLI's test push, at the outer repository instead of the temp one.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
  delete process.env[key];
}

const TEST_TIMEOUT_MS = 60_000;
/** The first release that carries the local folder as a background destination. */
const FIRST_RELEASE_WITH_LOCAL_FOLDER = '0.17.8';
const HINT = /Developers need CodeMie CLI (\S+) or newer for this command; anyone on an older version should run `codemie self-update` first\./;

let sandbox: string;

describe('analytics sync bootstrap: minimum-version hint', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-bootstrap-hint-')));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // @case bootstrap_minimum_version_hint_TC_001
  it('names a CLI version that carries the local folder, the same one this build reports', () => {
    const userHome = realDir(join(sandbox, 'user-home'));
    const gitConfig = join(userHome, '.gitconfig');
    writeFileSync(gitConfig, '[user]\n\temail = lead@example.com\n\tname = lead\n');
    const bare = join(sandbox, 'target.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig } });
    const homes = { codemieHome: realDir(join(sandbox, 'codemie-home')), userHome };

    const result = runIsolatedCli(
      homes,
      ['analytics', 'sync', 'bootstrap', '--git-repo', pathToFileURL(bare).href, '--include-external', 'always'],
      {
        cwd: realDir(join(sandbox, 'project')),
        env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_ALLOW_PROTOCOL: 'file' },
        timeoutMs: 45_000,
      }
    );

    expectExit(result, 0);
    const match = HINT.exec(result.stderr);
    expect(match, describeRun(result)).not.toBeNull(); // repro:precondition
    const printed = match![1];
    const packageVersion = (JSON.parse(readFileSync(resolve('./package.json'), 'utf-8')) as { version: string }).version;

    expect(compareVersions(printed, FIRST_RELEASE_WITH_LOCAL_FOLDER), `printed ${printed}`).toBeGreaterThanOrEqual(0); // repro:symptom
    expect(printed).toBe(packageVersion);
  }, TEST_TIMEOUT_MS);
});
