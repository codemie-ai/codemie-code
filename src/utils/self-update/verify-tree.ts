/**
 * Checks of an installed CodeMie tree before the pointer may name it: a staging folder or `versions/<v>`.
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exec } from '../exec.js';
import { installIdentity } from '../install-identity.js';
import { logger } from '../logger.js';
import { compareVersions } from '../version-utils.js';
import { getPlatformPackage } from '../../agents/plugins/codemie-code-binary.js';
import { CODEMIE_PACKAGE_NAME } from './active-version.js';

const KEYTAR_PROBE_TIMEOUT_MS = 30_000;
const START_PROBE_TIMEOUT_MS = 60_000;
const START_PROBE_KILL_GRACE_MS = 2_000;
const START_PROBE_REASON_MAX = 300;
/** Removed for the start check: these could lead its start-up code out of the throwaway home. */
const START_PROBE_UNSET_ENV = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'CODEMIE_DEBUG',
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Platform binary of `@codemieai/codemie-opencode` (or the wrapper's), looked up from `pkgRoot` up to `root` only. */
function resolveOpencodeBinary(root: string, pkgRoot: string): string | null {
  const binName = process.platform === 'win32' ? 'codemie.exe' : 'codemie';
  const candidates = [getPlatformPackage(), '@codemieai/codemie-opencode'].filter((p): p is string => !!p);
  for (const pkg of candidates) {
    let dir = pkgRoot;
    for (;;) {
      const bin = path.join(dir, 'node_modules', ...pkg.split('/'), 'bin', binName);
      if (existsSync(bin)) return bin;
      if (path.resolve(dir) === path.resolve(root)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** Exit code and output of `require('keytar')` resolved from `pkgJson`. */
async function probeKeytar(pkgJson: string, cwd: string): Promise<{ code: number; output: string }> {
  const probe = await exec(
    process.execPath,
    ['-e', "require('node:module').createRequire(process.argv[1])('keytar')", pkgJson],
    { cwd, timeout: KEYTAR_PROBE_TIMEOUT_MS, windowsHide: true, closeStdin: true }
  ).catch((error: unknown) => ({ code: 1, stdout: '', stderr: errorMessage(error) }));
  return { code: probe.code, output: probe.stderr || probe.stdout };
}

let runningKeytar: Promise<boolean> | undefined;

/**
 * Whether keytar loads from the running version. Where it does not (Linux without libsecret,
 * containers, WSL) CodeMie runs without the keychain, so a new tree that fails the same way is no
 * worse and must not block every update. Probed once per process.
 */
function keytarLoadsInRunningVersion(): Promise<boolean> {
  runningKeytar ??= (async () => {
    const root = installIdentity().codeRoot;
    return (await probeKeytar(path.join(root, 'package.json'), root)).code === 0;
  })();
  return runningKeytar;
}

/**
 * Whether the opencode binary resolves from the running version, searched up to the filesystem root
 * as the CLI itself does (npm may hoist it). Some installs never have it: no package is published
 * for the platform, or optional dependencies are omitted.
 */
function opencodeResolvesInRunningVersion(): boolean {
  const { codeRoot } = installIdentity();
  return resolveOpencodeBinary(path.parse(codeRoot).root, codeRoot) !== null;
}

/**
 * Whether the running Node satisfies an `engines.node` range made of `>=`, `<` and `^` comparators
 * and `||`. A comparator in any other form counts as satisfied: the start check still decides.
 */
function runningNodeSatisfies(range: string): boolean {
  const node = process.versions.node.split('-')[0];
  return range.split('||').some((alternative) =>
    alternative
      .replace(/(>=|<|\^)\s+/g, '$1')
      .trim()
      .split(/\s+/)
      .every((comparator) => {
        const match = /^(>=|<|\^)v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(comparator);
        if (!match) return true;
        const [, operator, major, minor = '0', patch = '0'] = match;
        const order = compareVersions(node, `${major}.${minor}.${patch}`);
        if (operator === '<') return order < 0;
        return order >= 0 && (operator === '>=' || node.split('.')[0] === major);
      })
  );
}

/**
 * Starts the tree's own `codemie --version` and returns why it does not report `target`, or null.
 * It runs in a throwaway home: start-up migrations write there and not to the user's files, and no
 * active-version pointer exists there, so the entry runs its own code. Under NODE_ENV=test
 * `bin/codemie.js` skips its update check, notices and Orca steps, and nothing else: with them the check
 * of a new release would itself ask the registry, start another installer and call Orca.
 */
async function probeStart(entry: string, target: string): Promise<string | null> {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'codemie-verify-'));
  try {
    const { code, stdout, stderr } = await exec(process.execPath, [entry, '--version'], {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, CODEMIE_HOME: path.join(home, '.codemie'), NODE_ENV: 'test' },
      unsetEnv: START_PROBE_UNSET_ENV,
      timeout: START_PROBE_TIMEOUT_MS,
      killGraceMs: START_PROBE_KILL_GRACE_MS,
      closeStdin: true,
      windowsHide: true,
    });
    if (code !== 0) {
      const lines = (stderr || stdout).split('\n').map((line) => line.trim());
      const detail = lines.find((line) => /error/i.test(line)) ?? lines[0];
      return `the installed CLI does not start (exit code ${code}): ${detail.slice(0, START_PROBE_REASON_MAX)}`;
    }
    // Migration progress is printed before the version
    const reported = stdout.trim().split('\n').pop()?.trim() ?? '';
    if (reported === target) return null;
    return `the installed CLI reports version "${reported.slice(0, START_PROBE_REASON_MAX)}", not ${target}`;
  } catch (error) {
    return `the installed CLI does not start: ${errorMessage(error)}`;
  } finally {
    await fs.rm(home, { recursive: true, force: true }).catch((error) => logger.debug(`[installer] could not remove ${home}:`, error));
  }
}

/**
 * Checks an installed tree (a staging folder or `versions/<v>`): the package version is `target`,
 * the running Node satisfies its `engines.node`, every bin entry exists, its CLI starts and reports
 * `target`, and keytar and the opencode binary work from it unless they do not in the running
 * version either. Returns why the tree is not usable, or null when it is.
 */
export async function verifyTree(root: string, target: string): Promise<string | null> {
  const pkgRoot = path.join(root, 'node_modules', ...CODEMIE_PACKAGE_NAME.split('/'));
  const pkgJson = path.join(pkgRoot, 'package.json');
  let pkg: { version?: unknown; bin?: unknown; engines?: { node?: unknown } };
  try {
    pkg = JSON.parse(await fs.readFile(pkgJson, 'utf-8')) as typeof pkg;
  } catch {
    return `${CODEMIE_PACKAGE_NAME} package.json is missing or unreadable`;
  }
  if (pkg.version !== target) return `installed version ${String(pkg.version)} does not match ${target}`;
  const nodeRange = pkg.engines?.node;
  if (typeof nodeRange === 'string' && !runningNodeSatisfies(nodeRange)) {
    return `version ${target} needs Node.js ${nodeRange}, this is ${process.versions.node}`;
  }

  const bin = typeof pkg.bin === 'object' && pkg.bin !== null ? (pkg.bin as Record<string, unknown>) : {};
  if (typeof bin.codemie !== 'string') return 'the codemie entry point is not declared';
  for (const [name, rel] of Object.entries(bin)) {
    if (typeof rel !== 'string' || !existsSync(path.join(pkgRoot, rel))) return `entry point ${name} is missing`;
  }

  const keytar = await probeKeytar(pkgJson, root);
  if (keytar.code !== 0) {
    if (await keytarLoadsInRunningVersion()) return `keytar does not load: ${keytar.output}`.trim();
    logger.debug('[installer] keytar does not load here, as in the running version; not blocking the update');
  }

  if (!resolveOpencodeBinary(root, pkgRoot)) {
    if (opencodeResolvesInRunningVersion()) return 'the codemie-opencode platform binary does not resolve';
    logger.debug('[installer] no codemie-opencode platform binary here, as in the running version; not blocking the update');
  }

  return probeStart(path.join(pkgRoot, bin.codemie), target);
}

/** True when `dir` exists, is owned by this user (the hand-off refuses other owners) and passes {@link verifyTree}. */
export async function isCompleteTarget(dir: string, target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
  } catch {
    return false;
  }
  return (await verifyTree(dir, target)) === null;
}
