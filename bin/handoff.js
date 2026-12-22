/**
 * Hand-off from the global package to the active version folder (EPMCDME-19526).
 *
 * Every global bin entry calls `handoff(<its bin name>)` before it loads anything else. When the
 * active-version pointer (`<CodeMie home>/versions/active.json`) is bound to this global install,
 * the entry of the same name in the package root of `<CodeMie home>/versions/<version>`
 * (`node_modules/@codemieai/code`, where `npm install --prefix` puts it) is imported in this
 * process and the calling stub stops. In every other case the stub runs its own (global) copy as before.
 *
 * FROZEN CODE: this file only changes when the global package is reinstalled through npm, never
 * through an automatic update, so it must stay minimal and read old and new pointers alike.
 * It imports only `node:` built-ins and never anything under `dist/`.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Same key as INSTALL_IDENTITY_KEY in src/utils/install-identity.ts. */
const IDENTITY_KEY = Symbol.for('codemie.install-identity');

/** Same key as VERSION_CODE_STARTED_KEY in src/utils/install-identity.ts: set once version code evaluates. */
const STARTED_KEY = Symbol.for('codemie.version-code-started');

/** Set by loadCommand() when the version could not load its command: the global copy takes over. */
const LOAD_FAILED_KEY = Symbol.for('codemie.version-load-failed');

/**
 * Errors of a version entry that could not be loaded at all: a module that cannot be found or
 * resolved, a file that cannot be read (quarantined, or locked by an antivirus), or one that does
 * not parse. They count only while the version code has not started.
 */
const LOAD_ERROR_CODES = new Set([
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_INVALID_PACKAGE_CONFIG',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'MODULE_NOT_FOUND',
  'EACCES',
  'EPERM',
  'EBUSY',
]);

/** Same rule as isValidVersionSegment in src/utils/self-update/active-version.ts. */
const VERSION_SEGMENT_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Same layout as versionPackageRoot() in src/utils/self-update/active-version.ts. */
const PACKAGE_ROOT_PARTS = ['node_modules', '@codemieai', 'code'];

/** Same rule as getCodemieHome() in src/utils/paths.ts. */
function codemieHome() {
  return process.env.CODEMIE_HOME ? process.env.CODEMIE_HOME : join(homedir(), '.codemie');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf-8'));
}

/** What `probe`, open to administrators only, says: true (allowed), false (refused) or null (cannot tell). */
function allowed(probe) {
  try {
    probe();
    return true;
  } catch (error) {
    return error && (error.code === 'EACCES' || error.code === 'EPERM') ? false : null;
  }
}

/**
 * Same rule as isElevatedProcess() in src/utils/self-update/elevation.ts: root outside Windows, an
 * elevated Administrator token on Windows. Only such a token may open the raw disk device or, asked on a
 * machine without that device, list the system's config folder (named without the environment, which the
 * user controls). When neither can tell, the process counts as elevated.
 */
function isElevated() {
  if (process.platform === 'win32') {
    return (
      allowed(() => closeSync(openSync('\\\\.\\PHYSICALDRIVE0', 'r'))) ??
      allowed(() => readdirSync('\\\\?\\GLOBALROOT\\SystemRoot\\System32\\config')) ??
      true
    );
  }
  return typeof process.geteuid === 'function' && process.geteuid() === 0;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The pointer when it is well formed and of a known schema, else null. */
function readPointer(versionsRoot) {
  const p = readJson(join(versionsRoot, 'active.json'));
  if (!p || typeof p !== 'object' || p.schema !== 1) return null;
  if (typeof p.version !== 'string' || p.version.length > 128 || !VERSION_SEGMENT_RE.test(p.version)) return null;
  if (typeof p.globalDir !== 'string' || typeof p.installedOver !== 'string') return null;
  return p;
}

/** Absolute path of bin entry `name` in the version package, when it exists inside the package root. */
function binEntry(root, pkg, name) {
  const rel = pkg.bin && typeof pkg.bin === 'object' ? pkg.bin[name] : undefined;
  if (typeof rel !== 'string') return null;
  const file = resolve(root, rel);
  if (!file.startsWith(root + sep) || !existsSync(file)) return null;
  return file;
}

/**
 * Decide whether the active version takes over this command. Returns what to import, or null
 * to run the global copy. Throws on any unexpected fs or JSON error; the caller treats that as null.
 */
function resolveHandoff(name) {
  // Re-entry guard: the version code itself calls handoff, and so does a nested import.
  if (globalThis[IDENTITY_KEY] !== undefined) return null;

  // Elevated: a root or Administrator process must not run code from a user-writable home folder.
  if (isElevated()) return null;
  const geteuid = typeof process.geteuid === 'function' ? process.geteuid.bind(process) : null;

  const globalRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  // CodeMie Connect bundles its own CLI and never self-updates.
  if (existsSync(join(globalRoot, 'codemie-connect.json'))) return null;

  const versionsRoot = join(codemieHome(), 'versions');
  const pointer = readPointer(versionsRoot);
  if (!pointer) return null;
  if (!samePath(realpathSync(pointer.globalDir), globalRoot)) return null;

  const globalVersion = readJson(join(globalRoot, 'package.json')).version;
  // A newer hand install over the global package wins over the version it was written over.
  if (pointer.installedOver !== globalVersion) return null;

  const folder = join(versionsRoot, pointer.version);
  const stat = statSync(folder);
  if (!stat.isDirectory()) return null;
  if (geteuid && stat.uid !== geteuid()) return null;

  // npm installed the package under node_modules of the version folder.
  const packageRoot = join(folder, ...PACKAGE_ROOT_PARTS);
  const pkg = readJson(join(packageRoot, 'package.json'));
  if (!pkg || pkg.version !== pointer.version) return null;

  // The version's codemie answers only for a name the version does not declare (a retired command).
  // A declared entry that is missing means a damaged folder: the global copy runs.
  const entry = binEntry(packageRoot, pkg, pkg.bin?.[name] === undefined ? 'codemie' : name);
  if (!entry) return null;

  return {
    entry,
    folder,
    identity: {
      stableEntry: join(globalRoot, 'bin', 'codemie.js'),
      globalRoot,
      codeRoot: packageRoot,
      version: pointer.version,
      invokedAs: name,
    },
  };
}

function removeFile(file) {
  try {
    unlinkSync(file);
  } catch {
    // Already gone; pruning ignores leases of dead PIDs anyway.
  }
}

/** Mark the folder as in use by this process until it exits, so pruning leaves it alone. Returns the lease file. */
function writeLease(folder) {
  const dir = join(folder, '.leases');
  mkdirSync(dir, { recursive: true });
  const lease = join(dir, String(process.pid));
  writeFileSync(lease, `${process.pid}\n`);
  process.on('exit', () => removeFile(lease));
  return lease;
}

/** True for an error of a version entry that could not load, raised before its command started. */
function isLoadFailure(error) {
  if (globalThis[LOAD_FAILED_KEY]) return true;
  if (globalThis[STARTED_KEY]) return false;
  return error instanceof SyntaxError || LOAD_ERROR_CODES.has(error && error.code);
}

/**
 * Load the modules of a command, before the command does any work.
 *
 * Under the hand-off every error in `load` is a load failure, whatever has already evaluated: the
 * entry must let it propagate (see handsBack), and handoff() then runs the global copy. Once `load`
 * is done the command counts as started, and a later error never runs it a second time.
 *
 * @template T
 * @param {() => Promise<T>} load imports only, one after another; no work of the command
 * @returns {Promise<T>}
 */
export async function loadCommand(load) {
  try {
    const modules = await load();
    globalThis[STARTED_KEY] = true;
    return modules;
  } catch (error) {
    globalThis[LOAD_FAILED_KEY] = true;
    throw error;
  }
}

/** True when a version entry must rethrow `error` instead of reporting it: the global copy takes over. */
export function handsBack(error) {
  return globalThis[IDENTITY_KEY] !== undefined && isLoadFailure(error);
}

/**
 * Hand the command `name` (a package.json `bin` name) off to the active version.
 *
 * Resolves true when the version folder's entry was imported and ran: the calling stub must stop.
 * Resolves false when the global copy should run, including on any error while deciding, so a
 * broken pointer or folder can never stop CodeMie from starting.
 * A version entry that cannot load its command (a missing, unreadable or unparsable module, found
 * before the command did any work) also resolves false, so a damaged version folder never stops
 * CodeMie from starting.
 * An error thrown by the version code itself (after it started) is not swallowed: the command has
 * already started there, and running it again from the global copy could repeat its side effects.
 *
 * @param {string} name
 * @returns {Promise<boolean>}
 */
export async function handoff(name) {
  let target;
  let lease;
  try {
    target = resolveHandoff(name);
    if (!target) return false;
    lease = writeLease(target.folder);
  } catch {
    return false;
  }

  globalThis[IDENTITY_KEY] = target.identity;
  try {
    await import(pathToFileURL(target.entry).href);
  } catch (error) {
    if (!isLoadFailure(error)) throw error;
    delete globalThis[IDENTITY_KEY];
    removeFile(lease);
    return false;
  }
  return true;
}
