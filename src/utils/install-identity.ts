import { readFileSync } from 'node:fs';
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

function fallbackIdentity(): InstallIdentity {
  // dist/utils/install-identity.js and src/utils/install-identity.ts both sit two levels below the package root.
  // node:url directly rather than paths.js, so loading this module needs nothing beyond Node built-ins.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  return {
    stableEntry: path.join(root, 'bin', 'codemie.js'),
    globalRoot: root,
    codeRoot: root,
    version: readPackageVersion(root),
    invokedAs: 'codemie',
  };
}

/** The identity of this install: the handed-off value, else inferred from this file's location. Read once. */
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
