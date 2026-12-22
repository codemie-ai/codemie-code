/**
 * The start-up update check of bin/codemie.js stays out of the way of `codemie self-update` and
 * `codemie update`, which install in the foreground and show progress (EPMCDME-19526, AC9).
 *
 * Runs the shipped bin/ files in a fake package under a temporary home, with the real
 * invocation-context module (transpiled here, so no build is needed) and stand-ins for the rest.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const STAND_INS: Record<string, string> = {
  'utils/logger.js': `export const logger = { setConsoleStream() {}, warn() {}, error() {} };\n`,
  'utils/cli-updater.js': `export const checkAndPromptForUpdate = async () => { console.log('update check'); };\n`,
  'utils/system-proxy-dispatcher.js': '',
  'migrations/index.js': `export const MigrationRunner = { hasPending: async () => false };\n`,
  'cli/program.js': '',
  'cli/first-time.js': '',
  'cli/commands/shared/analytics-collection/local-notice.js': '',
  'cli/index.js': `console.log('command ran');\n`,
};

describe('start-up update check', () => {
  let root: string;
  let packageDir: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'codemie-startup-check-')));
    packageDir = join(root, 'global');
    mkdirSync(packageDir);
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: '1.0.0', type: 'module' }));
    cpSync(join(REPO_ROOT, 'bin'), join(packageDir, 'bin'), { recursive: true });

    const modules = { ...STAND_INS };
    for (const name of ['invocation-context', 'scheduled-run', 'machine-output']) {
      modules[`utils/${name}.js`] = ts.transpileModule(readFileSync(join(REPO_ROOT, 'src', 'utils', `${name}.ts`), 'utf-8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
    }
    for (const [file, source] of Object.entries(modules)) {
      const target = join(packageDir, 'dist', file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: string[]): string[] {
    const home = join(root, 'home');
    const res = spawnSync(process.execPath, [join(packageDir, 'bin', 'codemie.js'), ...args], {
      // The check is off in test environments, so this child must not look like one.
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEMIE_HOME: join(home, '.codemie'), NODE_ENV: '', VITEST: '' },
      encoding: 'utf-8',
      timeout: 25_000,
    });
    return res.stdout.trim().split(/\r?\n/);
  }

  it('runs for other commands', () => {
    expect(run(['list'])).toEqual(['update check', 'command ran']);
  });

  it.each([
    { args: ['self-update'] },
    { args: ['update'] },
    { args: ['update', 'claude'] },
    { args: ['--task', 'x', 'self-update'] },
  ])('is skipped for $args', ({ args }) => {
    expect(run(args)).toEqual(['command ran']);
  });
});
