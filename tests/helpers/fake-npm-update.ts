import { spawn } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A throwaway copy of the built package plus a fake `npm`, to run the real `bin/codemie.js`
 * through a startup update check without a network or a real install.
 *
 * The fake `npm` answers `view <pkg> version` with a newer version and logs every call. An
 * `install` fails (exit 1) without touching anything, so the background installer the check starts
 * records a failed attempt and the global copy stays as it was.
 *
 * Needs `npm run build` first (the copy is made from `dist/`).
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_TIMEOUT_MS = 90_000;

export const FAKE_NEW_VERSION = '99.0.0';

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface FakeNpmUpdate {
  /** Root of the throwaway package copy. */
  readonly pkgDir: string;
  /** `bin/codemie.js` inside the copy. */
  readonly binPath: string;
  /** Fresh empty directory used as cwd by default. */
  readonly home: string;
  /** Start from a fresh home and an empty npm call log. */
  reset(): void;
  /** How many times the fake `npm` was asked to install. */
  installCount(): number;
  /** Arguments of every fake `npm` call so far, oldest first. */
  npmCalls(): string[][];
  /** Run the copy's `bin/codemie.js` as a non-TTY process with the stripped environment. */
  run(args: string[], options?: { env?: Record<string, string>; cwd?: string }): Promise<RunResult>;
  cleanup(): void;
}

const FAKE_NPM = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_NPM_CALLS_FILE, JSON.stringify(args) + '\\n');

if (args[0] === 'view') {
  console.log(process.env.FAKE_NPM_VERSION);
} else if (args[0] === 'prefix') {
  console.log(process.env.FAKE_NPM_PREFIX);
} else if (args[0] === 'config') {
  console.log(join(process.env.FAKE_NPM_PREFIX, '.npmrc'));
} else if (args[0] === 'install') {
  console.error('fake npm: install refused');
  process.exit(1);
} else {
  console.error('fake npm: unsupported command ' + args.join(' '));
  process.exit(1);
}
`;

/** Environment for a CLI start-up as a user's: no test flags, no inherited CODEMIE_* or npm config. */
function strippedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // lint-staged sets NO_COLOR; with vitest's FORCE_COLOR Node would warn on the child's stderr
  delete env.NO_COLOR;
  for (const key of Object.keys(env)) {
    if (key.startsWith('CODEMIE_') || key.startsWith('VITEST') || key.toLowerCase().startsWith('npm_config_')) {
      delete env[key];
    }
  }
  delete env.NODE_ENV;
  return env;
}

export function createFakeNpmUpdate(): FakeNpmUpdate {
  const root = mkdtempSync(join(tmpdir(), 'codemie-fake-update-'));
  const pkgDir = join(root, 'pkg');
  const binDir = join(root, 'fake-bin');
  const prefix = join(root, 'prefix');
  const callsFile = join(root, 'npm-calls.jsonl');

  mkdirSync(pkgDir);
  mkdirSync(binDir);
  mkdirSync(prefix);
  for (const entry of ['bin', 'dist', 'package.json']) {
    cpSync(join(REPO_ROOT, entry), join(pkgDir, entry), { recursive: true });
  }
  mkdirSync(join(pkgDir, 'src', 'utils'), { recursive: true });
  cpSync(join(REPO_ROOT, 'src', 'utils', 'tips.json'), join(pkgDir, 'src', 'utils', 'tips.json'));
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(pkgDir, 'node_modules'), 'junction');

  const fakeNpmScript = join(binDir, 'fake-npm.mjs');
  writeFileSync(fakeNpmScript, FAKE_NPM);
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'npm.cmd'), `@"${process.execPath}" "${fakeNpmScript}" %*\r\n`);
  } else {
    const shim = join(binDir, 'npm');
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeNpmScript}" "$@"\n`);
    chmodSync(shim, 0o755);
  }

  let home = '';

  function reset(): void {
    rmSync(callsFile, { force: true });
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    home = mkdtempSync(join(root, 'home-'));
  }

  function npmCalls(): string[][] {
    if (!existsSync(callsFile)) return [];
    return readFileSync(callsFile, 'utf-8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as string[]);
  }

  function installCount(): number {
    return npmCalls().filter(args => args[0] === 'install').length;
  }

  function run(args: string[], options: { env?: Record<string, string>; cwd?: string } = {}): Promise<RunResult> {
    const env = strippedEnv();
    env.PATH = `${binDir}${delimiter}${env.PATH ?? env.Path ?? ''}`;
    if (process.platform === 'win32') env.Path = env.PATH;
    env.HOME = home;
    env.USERPROFILE = home;
    env.APPDATA = join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
    env.DO_NOT_TRACK = '1';
    env.npm_config_update_notifier = 'false';
    env.CODEMIE_HOME = home;
    env.FAKE_NPM_VERSION = FAKE_NEW_VERSION;
    env.FAKE_NPM_PREFIX = prefix;
    env.FAKE_NPM_CALLS_FILE = callsFile;
    Object.assign(env, options.env);

    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [join(pkgDir, 'bin', 'codemie.js'), ...args], {
        cwd: options.cwd ?? home,
        env,
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.stdin.end();
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`codemie ${args.join(' ')} did not exit within ${RUN_TIMEOUT_MS}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, RUN_TIMEOUT_MS);
      child.on('error', error => {
        clearTimeout(timer);
        fail(error);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        done({ code, signal, stdout, stderr });
      });
    });
  }

  function cleanup(): void {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  reset();

  return {
    pkgDir,
    binPath: join(pkgDir, 'bin', 'codemie.js'),
    get home() {
      return home;
    },
    reset,
    installCount,
    npmCalls,
    run,
    cleanup,
  };
}
