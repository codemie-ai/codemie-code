import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { getCodemiePath } from '../paths.js';
import { writeFileAtomic } from '../atomic-write.js';
import { logger } from '../logger.js';
import { SelfUpdateError } from '../errors.js';

/**
 * The active-version pointer: which `~/.codemie/versions/<version>` folder the stable
 * global entry hands off to, and the global install it was written over.
 */
export interface ActiveVersion {
  schema: 1;
  version: string;
  /** Realpath of the global package the pointer was written over. */
  globalDir: string;
  /** Version of the global package at write time. */
  installedOver: string;
  /** Version that was active before this one (kept from pruning). */
  previous?: string;
}

const POINTER_FILE = 'active.json';

// A semver version (with optional prerelease and build parts) and nothing else: no
// separators, no dots-only segments, so it is always safe as one path segment.
const VERSION_SEGMENT_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Folder that holds every installed version and the pointer. */
export function versionsRoot(): string {
  return getCodemiePath('versions');
}

/** Path of the active-version pointer file. */
export function pointerPath(): string {
  return path.join(versionsRoot(), POINTER_FILE);
}

/** True when `v` is a semver version usable as a single folder name. */
export function isValidVersionSegment(v: string): boolean {
  return typeof v === 'string' && v.length <= 128 && VERSION_SEGMENT_RE.test(v);
}

/** Folder of one installed version; always derived from the version, never read from the pointer file. */
export function versionDir(v: string): string {
  return path.join(versionsRoot(), v);
}

/** Name of the package npm installs into a version folder. */
export const CODEMIE_PACKAGE_NAME = '@codemieai/code';

/**
 * Package root inside one version folder: updates run `npm install --prefix <staging>` and the
 * staging folder becomes `versions/<v>`, so package.json, bin/ and dist/ live under node_modules.
 */
export function versionPackageRoot(v: string): string {
  return path.join(versionDir(v), 'node_modules', ...CODEMIE_PACKAGE_NAME.split('/'));
}

/** Reads the pointer; a missing, unreadable, malformed, unknown-schema or unsafe pointer is `null`. */
export async function readActiveVersion(): Promise<ActiveVersion | null> {
  let raw: string;
  try {
    raw = await readFile(pointerPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.debug('[self-update] Active-version pointer is unreadable', error);
    }
    return null;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    logger.debug('[self-update] Active-version pointer is not valid JSON');
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;

  const { schema, version, globalDir, installedOver, previous } = data as Record<string, unknown>;
  if (schema !== 1) return null;
  if (typeof version !== 'string' || !isValidVersionSegment(version)) return null;
  if (typeof globalDir !== 'string' || globalDir.length === 0) return null;
  if (typeof installedOver !== 'string' || installedOver.length === 0) return null;

  const result: ActiveVersion = { schema: 1, version, globalDir, installedOver };
  if (typeof previous === 'string' && isValidVersionSegment(previous)) {
    result.previous = previous;
  }
  return result;
}

/** Writes the pointer atomically; a reader sees the old or the new file, never a partial one. */
export async function writeActiveVersion(p: ActiveVersion): Promise<void> {
  if (!isValidVersionSegment(p.version)) {
    throw new SelfUpdateError(`Refusing to write an active-version pointer with an invalid version: ${p.version}`);
  }
  const content: ActiveVersion = {
    schema: 1,
    version: p.version,
    globalDir: p.globalDir,
    installedOver: p.installedOver,
    ...(p.previous !== undefined && isValidVersionSegment(p.previous) ? { previous: p.previous } : {}),
  };
  await writeFileAtomic(pointerPath(), JSON.stringify(content, null, 2));
}

/** Removes the pointer; nothing to remove is not an error. */
export async function clearActiveVersion(): Promise<void> {
  try {
    await unlink(pointerPath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}
