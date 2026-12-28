/**
 * The staged CLI install on real folders: a fake package tree in a temp npm prefix, the start check and
 * postinstall run in real Node processes. Only npm itself is replaced, by a function that writes the package.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), notice: vi.fn() }
}));
vi.mock('../exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../exec.js')>();
  return { ...actual, exec: vi.fn(actual.exec) };
});
vi.mock('../processes.js', () => ({ installGlobal: vi.fn(), getLatestVersion: vi.fn() }));
vi.mock('../npm-prefix.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../npm-prefix.js')>()),
  getCodemieNpmPrefix: vi.fn()
}));
vi.mock('../atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../atomic-write.js')>();
  return { ...actual, renameWithRetry: vi.fn(actual.renameWithRetry) };
});

import { renameWithRetry } from '../atomic-write.js';
import { CLI_INSTALL_MAX_MS, installCliVersion } from '../cli-install.js';
import { UPDATE_LOCK_STALE_MS } from '../cli-updater.js';
import { CliUpdateError, NpmErrorCode } from '../errors.js';
import { exec } from '../exec.js';
import { logger } from '../logger.js';
import { getCodemieNpmPrefix, getCodemiePackageDir, getNpmBinDir } from '../npm-prefix.js';
import { installGlobal, type NpmInstallOptions } from '../processes.js';

const isWin = process.platform === 'win32';
const OLD = '1.0.0';
const NEW = '1.1.0';

interface FakePackage {
  commands?: string[];
  /** Source of bin/codemie.js; prints the version by default */
  launcher?: string;
}

/** A file system error as Node reports it. */
const fsError = (code: string): Error => Object.assign(new Error(`${code}: rename`), { code });
const commandFile = (name: string): string => (isWin ? `${name}.cmd` : name);

/** Write a package and its commands into an npm prefix, laid out as npm does it. */
async function writePackage(prefix: string, version: string, options: FakePackage = {}): Promise<void> {
  const { commands = ['codemie'], launcher = `console.log(${JSON.stringify(version)});` } = options;
  const packageDir = getCodemiePackageDir(prefix);
  const binDir = getNpmBinDir(prefix);
  await mkdir(path.join(packageDir, 'bin'), { recursive: true });
  await mkdir(path.join(packageDir, 'scripts'));
  await mkdir(binDir, { recursive: true });

  const bin = Object.fromEntries(commands.map(name => [name, `./bin/${name}.js`]));
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ type: 'module', version, bin }));
  await writeFile(
    path.join(packageDir, 'scripts', 'postinstall.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const prefixes = new Set([process.env.npm_config_prefix, process.env.NPM_CONFIG_PREFIX]);',
      "writeFileSync('postinstall-ran', [...prefixes].filter(Boolean).join());"
    ].join('\n')
  );
  for (const name of commands) {
    await writeFile(path.join(packageDir, 'bin', `${name}.js`), launcher);
    await writeCommand(binDir, name, '@codemieai/code');
  }
}

async function writeCommand(binDir: string, name: string, packageName: string): Promise<void> {
  const file = path.join(binDir, commandFile(name));
  if (isWin) {
    await writeFile(file, `@node "%~dp0\\node_modules\\${packageName.replace('/', '\\')}\\bin\\${name}.js" %*\r\n`);
  } else {
    await symlink(`../lib/node_modules/${packageName}/bin/${name}.js`, file);
  }
}

describe('installCliVersion', () => {
  let prefix: string;
  let packageDir: string;
  let modulesDir: string;

  const installedVersion = async (): Promise<string> =>
    JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8')).version;
  const runInstalled = async (): Promise<string> =>
    (await exec(process.execPath, [path.join(packageDir, 'bin', 'codemie.js'), '--version'])).stdout;
  const workDirs = async (): Promise<string[]> =>
    (await readdir(modulesDir)).filter(name => name.startsWith('.codemie-update-'));
  const commands = async (): Promise<string[]> =>
    (await readdir(getNpmBinDir(prefix), { withFileTypes: true })).filter(e => !e.isDirectory()).map(e => e.name).sort();

  const realRename = async (): Promise<typeof renameWithRetry> =>
    (await vi.importActual<typeof import('../atomic-write.js')>('../atomic-write.js')).renameWithRetry;

  /** Make "npm" install this package; like npm, it runs the staged postinstall unless scripts are off. */
  function npmInstalls(options: FakePackage & { version?: string; ignoreScripts?: boolean } = {}): void {
    vi.mocked(installGlobal).mockImplementation(async (_name: string, npm: NpmInstallOptions = {}) => {
      await writePackage(npm.prefix as string, options.version ?? NEW, options);
      if (!options.ignoreScripts) await writeFile(npm.env?.CODEMIE_STAGED_INSTALL as string, '');
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(installGlobal).mockReset();
    prefix = await mkdtemp(path.join(tmpdir(), 'codemie-cli-install-'));
    packageDir = getCodemiePackageDir(prefix);
    modulesDir = path.resolve(packageDir, '..', '..');
    await writePackage(prefix, OLD);
    vi.mocked(getCodemieNpmPrefix).mockReturnValue(prefix);
  });

  afterEach(async () => {
    vi.mocked(renameWithRetry).mockReset().mockImplementation(await realRename());
    await rm(prefix, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe('successful update', () => {
    it('keeps the old version runnable while npm works, then puts the new one at the same path', async () => {
      let duringInstall = '';
      vi.mocked(installGlobal).mockImplementation(async (_name: string, npm: NpmInstallOptions = {}) => {
        await writePackage(npm.prefix as string, NEW);
        duringInstall = await runInstalled();
      });

      await installCliVersion(NEW);

      expect(duringInstall).toBe(OLD);
      expect(await runInstalled()).toBe(NEW);
      expect(await workDirs()).toEqual([]);
    });

    it('adds new commands, removes dropped ones and leaves the commands of other packages', async () => {
      const binDir = getNpmBinDir(prefix);
      await rm(packageDir, { recursive: true });
      await rm(path.join(binDir, commandFile('codemie')));
      await writePackage(prefix, OLD, { commands: ['codemie', 'codemie-dropped', 'codemie-taken'] });
      await rm(path.join(binDir, commandFile('codemie-taken')));
      await writeCommand(binDir, 'codemie-taken', 'another-package');
      npmInstalls({ commands: ['codemie', 'codemie-added'] });

      await installCliVersion(NEW);

      expect(await commands()).toEqual(['codemie', 'codemie-added', 'codemie-taken'].map(commandFile).sort());
    });

    it('updates the other commands when one is locked, leaves no temp file and says which one is old', async () => {
      npmInstalls({ commands: ['codemie', 'codemie-a', 'codemie-locked', 'codemie-z'] });
      const rename = await realRename();
      vi.mocked(renameWithRetry).mockImplementation(async (from, to, attempts) => {
        if (to.includes('codemie-locked')) throw fsError('EBUSY');
        return rename(from, to, attempts);
      });

      await installCliVersion(NEW);

      expect(await commands()).toEqual(['codemie', 'codemie-a', 'codemie-z'].map(commandFile).sort());
      expect(logger.notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(commandFile('codemie-locked')));
    });

    it('keeps the installed commands when npm links none (bin-links=false)', async () => {
      npmInstalls();
      const install = vi.mocked(installGlobal).getMockImplementation()!;
      vi.mocked(installGlobal).mockImplementation(async (name, npm) => {
        await install(name, npm);
        const binDir = getNpmBinDir(npm?.prefix as string);
        if (isWin) await rm(path.join(binDir, commandFile('codemie')));
        else await rm(binDir, { recursive: true });
      });

      await installCliVersion(NEW);

      expect(await installedVersion()).toBe(NEW);
      expect(await commands()).toEqual([commandFile('codemie')]);
    });

    it('runs postinstall from the final location, with the prefix of this install only', async () => {
      // npm reads the variable in either case, and Windows keeps just one of the two spellings
      vi.stubEnv('NPM_CONFIG_PREFIX', path.join(prefix, 'another-prefix'));
      npmInstalls();

      try {
        await installCliVersion(NEW);
      } finally {
        vi.unstubAllEnvs();
      }

      expect(await readFile(path.join(packageDir, 'postinstall-ran'), 'utf8')).toBe(prefix);
    });

    it('does not run postinstall when npm did not (ignore-scripts)', async () => {
      npmInstalls({ ignoreScripts: true });

      await installCliVersion(NEW);

      expect(await installedVersion()).toBe(NEW);
      expect(existsSync(path.join(packageDir, 'postinstall-ran'))).toBe(false);
    });

    it('removes the work folder of an interrupted update but not one that may still be in use', async () => {
      const orphan = path.join(modulesDir, '.codemie-update-orphan');
      const running = path.join(modulesDir, '.codemie-update-running');
      await mkdir(orphan);
      await mkdir(running);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(orphan, twoHoursAgo, twoHoursAgo);
      npmInstalls();

      await installCliVersion(NEW);

      expect(await workDirs()).toEqual(['.codemie-update-running']);
    });

    it.runIf(isWin)('does not wait for a program of the old version that is still running', async () => {
      // Windows moves a running .exe but does not delete it; CodeMie Code's codemie.exe lies as deep as this one
      const exe = path.join(packageDir, 'node_modules', '@codemieai', 'agent', 'bin', 'codemie.exe');
      await mkdir(path.dirname(exe), { recursive: true });
      await copyFile(process.execPath, exe);
      const program = spawn(exe, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const exited = once(program, 'exit');
      try {
        await once(program, 'spawn');
        npmInstalls();

        await installCliVersion(NEW);

        expect(await installedVersion()).toBe(NEW);
        expect(program.exitCode).toBeNull();
        expect(await workDirs()).toHaveLength(1);
      } finally {
        program.kill();
        await exited;
      }
    });
  });

  describe('failed update keeps the installed version', () => {
    afterEach(async () => {
      expect(await runInstalled()).toBe(OLD);
      expect(await workDirs()).toEqual([]);
    });

    it('when npm fails', async () => {
      vi.mocked(installGlobal).mockRejectedValue(new Error('Command timed out'));

      await expect(installCliVersion(NEW)).rejects.toThrow('Command timed out');
    });

    it.each([
      { name: 'crashes on start', options: { launcher: 'process.exit(1);' } },
      { name: 'is killed by a signal', options: { launcher: "process.kill(process.pid, 'SIGKILL');" } },
      { name: 'reports another version', options: { version: '1.0.5' } }
    ])('when the new version $name', async ({ options }) => {
      npmInstalls(options);

      await expect(installCliVersion(NEW)).rejects.toThrow(CliUpdateError);
    });

    it('when the new version hangs on start', async () => {
      npmInstalls();
      vi.mocked(exec).mockRejectedValueOnce(new Error('Command timed out after 60000ms'));

      await expect(installCliVersion(NEW)).rejects.toThrow(CliUpdateError);
    });

    it('when its files are in use', async () => {
      npmInstalls();
      vi.mocked(renameWithRetry).mockRejectedValueOnce(fsError('EBUSY'));

      await expect(installCliVersion(NEW)).rejects.toThrow(/in use and was not replaced \(EBUSY.*codemie proxy stop/);
    });

    it('when its folder is gone for another reason, without blaming open sessions', async () => {
      npmInstalls();
      vi.mocked(renameWithRetry).mockRejectedValueOnce(fsError('ENOENT'));

      await expect(installCliVersion(NEW)).rejects.toThrow(/^The installed CodeMie CLI was not replaced \(ENOENT/);
    });

    it('when the new version cannot be put in place', async () => {
      npmInstalls();
      vi.mocked(renameWithRetry).mockImplementationOnce(await realRename()).mockRejectedValueOnce(fsError('EBUSY'));

      await expect(installCliVersion(NEW)).rejects.toThrow(/the installed version is kept \(EBUSY/);
    });
  });

  it('keeps the only copy of the old version and says where it is when it cannot be put back', async () => {
    npmInstalls();
    vi.mocked(renameWithRetry).mockImplementationOnce(await realRename()).mockRejectedValue(fsError('EBUSY'));

    const error = await installCliVersion(NEW).catch((e: unknown) => e);

    const [workDir] = await workDirs();
    const previousDir = path.join(modulesDir, workDir, 'previous');
    expect(error).toBeInstanceOf(CliUpdateError);
    expect((error as Error).message).toContain(previousDir);
    expect(JSON.parse(await readFile(path.join(previousDir, 'package.json'), 'utf8')).version).toBe(OLD);
  });

  it('removes no work folder while the package is missing: one of them may hold it', async () => {
    const workDir = path.join(modulesDir, '.codemie-update-halfway');
    await mkdir(workDir);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(workDir, twoHoursAgo, twoHoursAgo);
    await rm(packageDir, { recursive: true });

    await expect(installCliVersion(NEW)).rejects.toThrow('ENOENT');

    expect(await workDirs()).toEqual(['.codemie-update-halfway']);
  });

  it('waits about 10 seconds for files that Windows holds after the install', async () => {
    npmInstalls();

    await installCliVersion(NEW);

    expect(vi.mocked(renameWithRetry).mock.calls.slice(0, 2).map(call => call[2])).toEqual([32, 32]);
  });

  describe('falls back to an in-place install', () => {
    const expectInPlaceInstall = async (): Promise<void> => {
      expect(installGlobal).toHaveBeenCalledTimes(2);
      const options = vi.mocked(installGlobal).mock.calls[1][1];
      expect(options).toMatchObject({ version: NEW, force: true });
      expect(options).not.toHaveProperty('prefix');
      expect(options).not.toHaveProperty('env');
      expect(await workDirs()).toEqual([]);
    };

    it('when the package belongs to a container image layer and cannot be renamed', async () => {
      npmInstalls();
      vi.mocked(installGlobal).mockImplementationOnce(vi.mocked(installGlobal).getMockImplementation()!);
      vi.mocked(installGlobal).mockResolvedValue(undefined);
      vi.mocked(renameWithRetry).mockRejectedValueOnce(fsError('EXDEV'));

      await installCliVersion(NEW);

      await expectInPlaceInstall();
      expect(await runInstalled()).toBe(OLD);
    });

    it('when npm puts a peer dependency next to the package', async () => {
      vi.mocked(installGlobal).mockImplementationOnce(async (_name: string, npm: NpmInstallOptions = {}) => {
        await writePackage(npm.prefix as string, NEW);
        await mkdir(path.resolve(getCodemiePackageDir(npm.prefix as string), '..', '..', 'some-peer'));
      });

      await installCliVersion(NEW);

      await expectInPlaceInstall();
    });
  });

  // chmod does not limit root, and Windows ignores it for folders
  it.skipIf(isWin || process.getuid?.() === 0).each([
    { name: 'node_modules', dir: () => modulesDir },
    { name: 'the scope folder', dir: () => path.dirname(packageDir) },
    { name: 'the package folder', dir: () => packageDir }
  ])('names missing write access to $name before downloading anything', async ({ dir }) => {
    await chmod(dir(), 0o555);
    try {
      await expect(installCliVersion(NEW)).rejects.toMatchObject({
        code: NpmErrorCode.PERMISSION_ERROR,
        message: expect.stringContaining('elevated permissions')
      });
      expect(installGlobal).not.toHaveBeenCalled();
    } finally {
      await chmod(dir(), 0o755);
    }
  });

  it('leaves the engine and peer checks of npm on: the work folder is empty, there is nothing to force', async () => {
    npmInstalls();

    await installCliVersion(NEW);

    expect(vi.mocked(installGlobal).mock.calls[0][1]).not.toHaveProperty('force');
  });

  it('installs in place when CodeMie does not run from an npm prefix', async () => {
    vi.mocked(getCodemieNpmPrefix).mockReturnValue(null);

    await installCliVersion(NEW);

    expect(vi.mocked(installGlobal).mock.calls[0][1]).not.toHaveProperty('prefix');
    expect(await installedVersion()).toBe(OLD);
  });

  it('gives npm 3 minutes and ends before the update lock expires', async () => {
    npmInstalls();

    await installCliVersion(NEW);

    expect(vi.mocked(installGlobal).mock.calls[0][1]?.timeout).toBe(3 * 60 * 1000);
    expect(CLI_INSTALL_MAX_MS).toBeGreaterThan(3 * 60 * 1000);
    expect(CLI_INSTALL_MAX_MS).toBeLessThan(UPDATE_LOCK_STALE_MS);
  });
});

describe('scripts/postinstall.mjs in a staged install', () => {
  it('only reports that npm ran it', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'codemie-postinstall-'));
    try {
      const marker = path.join(home, 'marker');
      const script = fileURLToPath(new URL('../../../scripts/postinstall.mjs', import.meta.url));

      const result = await exec(process.execPath, [script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          // A bin folder that is not on PATH: a full run adds it to .bashrc
          SHELL: '/bin/bash',
          npm_config_prefix: path.join(home, 'prefix'),
          npm_config_global: 'true',
          CODEMIE_STAGED_INSTALL: marker
        }
      });

      expect(result.code).toBe(0);
      expect(await readdir(home)).toEqual(['marker']);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
