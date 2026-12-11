/**
 * Claude Desktop's profile library, read: `configLibrary/_meta.json` and every profile file it lists, strictly (for
 * connect and disconnect), or just the applied entry, leniently (for routing decisions). Reads only; the shapes and the
 * key table live in `claude-desktop.profile.ts`.
 */

import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import {
  META_FILE,
  appliedConfigId,
  isRecord,
  normalizeProfile,
  profilePath,
  type ConfigMeta,
  type NormalizedProfile,
} from './claude-desktop.profile.js';

export interface LibraryProfile {
  name: string;
  raw: unknown;
  shape: NormalizedProfile;
  /** SHA-256 of the file's text, to tell a later read that the file changed. */
  hash: string;
}

export interface Library {
  baseDir: string;
  libDir: string;
  meta: ConfigMeta;
  profiles: Map<string, LibraryProfile>;
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readJsonObject(path: string, what: string): Promise<{ raw: Record<string, unknown>; text: string }> {
  let text: string;
  try {
    text = await readFile(path, 'utf-8');
  } catch (error) {
    throw new ConfigurationError(`${what} at ${path} cannot be read: ${describeError(error)}. No file was changed.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigurationError(`${what} at ${path} is not valid JSON: ${describeError(error)}. No file was changed.`);
  }
  if (!isRecord(parsed)) {
    throw new ConfigurationError(`${what} at ${path} is not a JSON object. No file was changed.`);
  }
  return { raw: parsed, text };
}

/**
 * Desktop's profile library, read once and strictly: the index and every profile it lists. An index or a listed file
 * that is missing, unreadable, not JSON or not an object, and an id that is not a safe file name, is a
 * `ConfigurationError` naming the file; nothing is written. No index at all is an empty library. With `include`, a
 * listed profile it rejects is not opened (its id is still checked); the rest are read as strictly as ever.
 */
export async function readLibrary(
  baseDir: string,
  localKey?: string,
  include?: (id: string, meta: ConfigMeta) => boolean
): Promise<Library> {
  const libDir = join(baseDir, 'configLibrary');
  const metaPath = join(libDir, META_FILE);
  if (!(await fileExists(metaPath))) return { baseDir, libDir, meta: {}, profiles: new Map() };
  const metaRead = await readJsonObject(metaPath, 'Claude Desktop config index');
  const meta = metaRead.raw as ConfigMeta;
  const entries: unknown = meta.entries;
  if (entries !== undefined && !Array.isArray(entries)) {
    throw new ConfigurationError(`Claude Desktop config index at ${metaPath} has entries that are not a list. No file was changed.`);
  }

  const profiles = new Map<string, LibraryProfile>();
  for (const entry of (entries ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      throw new ConfigurationError(`Claude Desktop config index at ${metaPath} lists an entry without an id. No file was changed.`);
    }
    const path = profilePath(libDir, entry.id);
    if (include !== undefined && !include(entry.id, meta)) continue;
    const { raw, text } = await readJsonObject(path, 'Claude Desktop profile');
    profiles.set(entry.id, {
      name: typeof entry.name === 'string' ? entry.name : '',
      raw,
      shape: normalizeProfile(raw, localKey),
      hash: hashOf(text),
    });
  }
  return { baseDir, libDir, meta, profiles };
}

/** False only when `path` does not exist; any other failure to reach it is left for the read that follows to report. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** What one read of Desktop's applied entry found; never throws. */
export type AppliedProfile =
  | { kind: 'no-meta' | 'meta-unreadable' | 'no-applied' | 'unsafe-id' | 'entry-missing' | 'entry-unreadable'; path: string }
  | { kind: 'entry'; id: string; path: string; raw: Record<string, unknown>; shape: NormalizedProfile };

/**
 * Desktop's applied entry (`_meta.json` → `appliedId` → `<appliedId>.json`) from one read, with every way it can fail
 * told apart: no index, an index that does not parse, an index without an `appliedId`, an `appliedId` that is not a
 * safe file name, an entry that is missing, an entry that is unreadable or not an object. Never throws.
 */
export async function readAppliedProfile(baseDir: string, localKey?: string): Promise<AppliedProfile> {
  const libDir = join(baseDir, 'configLibrary');
  const metaPath = join(libDir, META_FILE);
  let meta: unknown;
  try {
    meta = JSON.parse(await readFile(metaPath, 'utf-8'));
  } catch (error) {
    logger.debug('[claude-desktop] Claude Desktop config index not readable', ...sanitizeLogArgs(error));
    return { kind: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'no-meta' : 'meta-unreadable', path: metaPath };
  }
  if (!isRecord(meta) || meta.appliedId === undefined) return { kind: 'no-applied', path: metaPath };
  const id = appliedConfigId(meta);
  if (!id) return { kind: 'unsafe-id', path: metaPath };
  const path = join(libDir, `${id}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf-8'));
  } catch (error) {
    logger.debug('[claude-desktop] Claude Desktop applied entry not readable', ...sanitizeLogArgs(error));
    return { kind: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'entry-missing' : 'entry-unreadable', path };
  }
  if (!isRecord(raw)) return { kind: 'entry-unreadable', path };
  return { kind: 'entry', id, path, raw, shape: normalizeProfile(raw, localKey) };
}
