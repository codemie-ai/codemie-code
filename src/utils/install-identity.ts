import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Which CodeMie install is running: the stable global entry and the folder whose code executes. */
export interface InstallIdentity {
  /** `<globalRoot>/bin/codemie.js`: the entry that hooks and agents re-launch. */
  stableEntry: string;
  /** Root of the stable global package. */
  globalRoot: string;
  /** Root of the folder whose code is running (a `~/.codemie/versions/<v>` folder, or the package itself). */
  codeRoot: string;
  /** Version of the running code. */
  version: string;
  /** Name the user launched, e.g. `codemie` or `codemie-claude`. */
  invokedAs: string;
}

/**
 * Global key the hand-off (`bin/handoff.js`, plain JS) sets before importing a version folder.
 * The identity travels in-process only, never through an env var that hooks and agents inherit.
 */
export const INSTALL_IDENTITY_KEY: unique symbol = Symbol.for('codemie.install-identity');

/**
 * Set when this module evaluates, i.e. once the running version's code has started. `bin/handoff.js`
 * reads it to tell a version entry that could not load at all (run the global copy instead) from a
 * failure inside a command that already started (never run twice).
 */
export const VERSION_CODE_STARTED_KEY: unique symbol = Symbol.for('codemie.version-code-started');
(globalThis as unknown as Record<symbol, boolean | undefined>)[VERSION_CODE_STARTED_KEY] = true;

let cached: InstallIdentity | undefined;

/** Version from `<root>/package.json`, or '' when it cannot be read: modules call this at import time. */
function readPackageVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

/** Same rule as versionsRoot() in self-update/active-version.ts, repeated to keep this module on built-ins only. */
function versionsFolder(): string {
  return path.resolve(process.env.CODEMIE_HOME || path.join(homedir(), '.codemie'), 'versions');
}

/** Real path, or the absolute path as given when nothing is there. */
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * True when `p` lies in `<CodeMie home>/versions`, whose folders a later update prunes. Links are
 * followed; a path that no longer exists (a pruned folder) is judged by its name.
 */
export function isInVersionsFolder(p: string): boolean {
  const versions = versionsFolder();
  const real = realOrSelf(p);
  return isInside(realOrSelf(versions), real) || (real === path.resolve(p) && isInside(versions, real));
}

/**
 * The global package the active-version pointer was written over, or null when the pointer is missing
 * or malformed, or does not name a CodeMie package outside the versions folder.
 */
function pointedGlobalRoot(): string | null {
  try {
    const pointer = JSON.parse(readFileSync(path.join(versionsFolder(), 'active.json'), 'utf-8')) as {
      schema?: unknown;
      globalDir?: unknown;
    } | null;
    if (pointer?.schema !== 1 || typeof pointer.globalDir !== 'string') return null;
    if (!path.isAbsolute(pointer.globalDir)) return null;
    const root = realpathSync(pointer.globalDir);
    if (isInVersionsFolder(root)) return null;
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8')) as { name?: unknown } | null;
    return pkg?.name === '@codemieai/code' ? root : null;
  } catch {
    return null;
  }
}

/** The global package of the code that runs from `root`. */
function globalRootFor(root: string): string {
  try {
    // Without a usable pointer the running folder is the only install known to work, and nothing
    // prunes it until a later update writes a pointer.
    return isInVersionsFolder(root) ? (pointedGlobalRoot() ?? root) : root;
  } catch {
    return root;
  }
}

function fallbackIdentity(): InstallIdentity {
  // dist/utils/install-identity.js and src/utils/install-identity.ts both sit two levels below the package root.
  // node:url directly rather than paths.js, so loading this module needs nothing beyond Node built-ins.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const globalRoot = globalRootFor(root);
  return {
    stableEntry: path.join(globalRoot, 'bin', 'codemie.js'),
    globalRoot,
    codeRoot: root,
    version: readPackageVersion(root),
    invokedAs: 'codemie',
  };
}

/**
 * The identity of this install: the handed-off value, else inferred from this file's location and,
 * for a version folder started directly, from the active-version pointer. Read once.
 */
export function installIdentity(): InstallIdentity {
  if (!cached) {
    const handed = (globalThis as unknown as Record<symbol, InstallIdentity | undefined>)[INSTALL_IDENTITY_KEY];
    cached = handed ?? fallbackIdentity();
  }
  return cached;
}

/** The stable global entry (`<globalRoot>/bin/codemie.js`). */
export function stableEntry(): string {
  return installIdentity().stableEntry;
}

/** The folder whose code is running. */
export function codeRoot(): string {
  return installIdentity().codeRoot;
}

/** Version of the running code. */
export function activeVersion(): string {
  return installIdentity().version;
}
