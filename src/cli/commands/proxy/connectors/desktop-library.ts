/**
 * Claude Desktop's profile library, written: the exclusive lock connect and disconnect share, the state record of
 * which profile is CodeMie's (names, ids and host:port only; never a key or a setting value), and the strict apply of
 * the CodeMie profile. Every write goes through `writeJsonFileAtomic`; every profile id becomes a path only through
 * `profilePath`. Nothing CodeMie-specific is ever written into Desktop's own files.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  appliedConfigId,
  classify,
  profilePath,
  type ConfigMeta,
  type ConfigMetaEntry,
  type ProfileKind,
} from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { readLibrary, type Library } from '@/telemetry/clients/claude-desktop/claude-desktop.library.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { getCodemiePath } from '@/utils/paths.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { DEFAULT_GATEWAY_KEY, readState } from '../daemon-manager.js';

export const CODEMIE_PROFILE_NAME = 'CodeMie Proxy';

export type LegacyKeyKind = 'sealed' | 'local' | 'plain';

export interface LegacyProfileRecord {
  id: string;
  name: string;
  /** host:port only. */
  gateway: string;
  keyKind: LegacyKeyKind;
  seenAt: string;
}

export interface DesktopState {
  version: 1;
  baseDir: string;
  codemieProfileId: string | null;
  applied: boolean;
  previousAppliedId: string | null;
  sourceProfile: { kind: 'profile'; id: string; name: string } | null;
  imported: { mcp: string[]; marketplaces: string[]; settings: string[] };
  legacyProfiles: LegacyProfileRecord[];
}

export interface ApplyArgs {
  baseDir: string;
  /** The id to write the CodeMie profile under; null finds the record's profile (or the name fallback) or makes a new id. */
  profileId: string | null;
  profile: Record<string, unknown>;
  /** The source profile's hash at listing time; a different hash now aborts with nothing written. */
  sourceHash: { id: string; hash: string } | null;
  state: Omit<DesktopState, 'applied' | 'previousAppliedId'>;
  /** The daemon's shared gateway key, to tell a local key from a plain one; read from the daemon's record when absent. */
  localKey?: string;
}

export interface LockOptions {
  /** How long to wait for another holder before giving up. */
  waitMs?: number;
}

const STATE_FILE = 'desktop-profile-state.json';
const LOCK_FILE = 'desktop-profile.lock';
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MIN_MS = 25;
const LOCK_RETRY_MAX_MS = 200;
/** A lock file with no readable pid (a holder that died between creating and filling it) is stale after this long. */
const UNREADABLE_LOCK_STALE_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function getDesktopStatePath(): string {
  return getCodemiePath('proxy', STATE_FILE);
}

function parseLegacy(value: unknown): LegacyProfileRecord | null {
  if (!isRecord(value)) return null;
  const { id, name, gateway, keyKind, seenAt } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof gateway !== 'string' || typeof seenAt !== 'string') return null;
  if (keyKind !== 'sealed' && keyKind !== 'local' && keyKind !== 'plain') return null;
  return { id, name, gateway, keyKind, seenAt };
}

function parseState(value: unknown): DesktopState | null {
  if (!isRecord(value) || value.version !== 1) return null;
  const { baseDir, codemieProfileId, applied, previousAppliedId, sourceProfile, imported, legacyProfiles } = value;
  if (typeof baseDir !== 'string' || typeof applied !== 'boolean') return null;
  if (codemieProfileId !== null && typeof codemieProfileId !== 'string') return null;
  if (previousAppliedId !== null && typeof previousAppliedId !== 'string') return null;
  if (!isRecord(imported) || !isStringArray(imported.mcp) || !isStringArray(imported.marketplaces) || !isStringArray(imported.settings)) return null;
  let source: DesktopState['sourceProfile'] = null;
  if (sourceProfile !== null) {
    if (!isRecord(sourceProfile) || sourceProfile.kind !== 'profile' || typeof sourceProfile.id !== 'string' || typeof sourceProfile.name !== 'string') return null;
    source = { kind: 'profile', id: sourceProfile.id, name: sourceProfile.name };
  }
  if (!Array.isArray(legacyProfiles)) return null;
  return {
    version: 1,
    baseDir,
    codemieProfileId,
    applied,
    previousAppliedId,
    sourceProfile: source,
    imported: { mcp: [...imported.mcp], marketplaces: [...imported.marketplaces], settings: [...imported.settings] },
    legacyProfiles: legacyProfiles.map(parseLegacy).filter((entry): entry is LegacyProfileRecord => entry !== null),
  };
}

/** The state record; absent, unreadable or of another version is null (the last two logged), never an error. */
export async function readDesktopState(): Promise<DesktopState | null> {
  let text: string;
  try {
    text = await readFile(getDesktopStatePath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.debug('[claude-desktop] Desktop profile state not readable', ...sanitizeLogArgs(error));
    }
    return null;
  }
  try {
    const state = parseState(JSON.parse(text));
    if (state === null) logger.debug('[claude-desktop] Desktop profile state has an unknown shape; treated as absent');
    return state;
  } catch (error) {
    logger.debug('[claude-desktop] Desktop profile state is not valid JSON; treated as absent', ...sanitizeLogArgs(error));
    return null;
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists under another user
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

/** Whether the lock file at `path` belongs to a holder that is gone; a file that vanished meanwhile is not stale, just free. */
async function lockIsStale(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, 'utf-8');
  } catch {
    return false;
  }
  const pid = Number.parseInt(text.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) return !pidIsAlive(pid);
  try {
    return Date.now() - (await stat(path)).mtimeMs > UNREADABLE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

async function acquireLock(path: string, waitMs: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + waitMs;
  let delay = LOCK_RETRY_MIN_MS;
  for (;;) {
    try {
      await writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
    if (await lockIsStale(path)) {
      logger.debug('[claude-desktop] Reclaiming a Desktop profile lock left by a process that is gone');
      await unlink(path).catch(() => undefined);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new ConfigurationError(
        `Another CodeMie command is changing Claude Desktop's profiles (lock file ${path}). ` +
        'Wait for it to finish and retry. No file was changed.'
      );
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
  }
}

async function releaseLock(path: string): Promise<void> {
  try {
    // Only remove a lock that is still ours
    if ((await readFile(path, 'utf-8')).trim() === String(process.pid)) await unlink(path);
  } catch (error) {
    logger.debug('[claude-desktop] Desktop profile lock not released', ...sanitizeLogArgs(error));
  }
}

/**
 * Runs `fn` holding the exclusive Desktop profile lock (one file under `~/.codemie/proxy/`, shared by connect and
 * disconnect). A lock whose holder process is gone is reclaimed; one held by a live process is waited for with a short
 * backoff, then fails with a `ConfigurationError` naming the lock file. Not re-entrant.
 */
export async function withDesktopLock<T>(fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const path = getCodemiePath('proxy', LOCK_FILE);
  await acquireLock(path, options.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  try {
    return await fn();
  } finally {
    await releaseLock(path);
  }
}

function hostPortOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** Legacy profiles of the fresh library that no list holds yet; `seenAt` is now. */
function discoverLegacy(library: Library, kinds: Map<string, ProfileKind>, known: Set<string>): LegacyProfileRecord[] {
  const found: LegacyProfileRecord[] = [];
  for (const [id, profile] of library.profiles) {
    if (kinds.get(id) !== 'legacy' || known.has(id)) continue;
    const gateway = hostPortOf(profile.shape.gatewayUrl);
    const keyKind = profile.shape.keyKind;
    if (gateway === null || keyKind === 'none') continue;
    found.push({ id, name: profile.name, gateway, keyKind, seenAt: new Date().toISOString() });
  }
  return found;
}

function mergeLegacy(...lists: LegacyProfileRecord[][]): LegacyProfileRecord[] {
  const merged = new Map<string, LegacyProfileRecord>();
  for (const entry of lists.flat()) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}

function entriesOf(meta: ConfigMeta): ConfigMetaEntry[] {
  return Array.isArray(meta.entries) ? meta.entries : [];
}

/** The id the CodeMie profile is written under: an explicit one, else the record's, else the name fallback, else new. */
function resolveCodemieId(args: ApplyArgs, library: Library, kinds: Map<string, ProfileKind>, record: DesktopState | null): string {
  if (args.profileId !== null) {
    profilePath(library.libDir, args.profileId);
    if (library.profiles.has(args.profileId) && kinds.get(args.profileId) !== 'codemie') {
      throw new ConfigurationError(
        `Claude Desktop profile ${JSON.stringify(args.profileId)} in ${library.libDir} is not CodeMie's; it was not overwritten. No file was changed.`
      );
    }
    return args.profileId;
  }
  for (const [id, kind] of kinds) {
    if (kind === 'codemie') return id;
  }
  if (record?.codemieProfileId) {
    logger.debug('[claude-desktop] The recorded CodeMie profile is gone or no longer CodeMie\'s; a new one is made');
  }
  return randomUUID();
}

function classifyAll(library: Library, record: DesktopState | null, localKey: string): Map<string, ProfileKind> {
  const kinds = new Map<string, ProfileKind>();
  for (const [id, profile] of library.profiles) {
    kinds.set(id, classify(profile.shape, id, profile.name, record, localKey));
  }
  return kinds;
}

function assertSourceUnchanged(library: Library, sourceHash: ApplyArgs['sourceHash']): void {
  if (sourceHash === null) return;
  const current = library.profiles.get(sourceHash.id);
  if (current === undefined || current.hash !== sourceHash.hash) {
    throw new ConfigurationError(
      `Claude Desktop profile ${JSON.stringify(sourceHash.id)} in ${library.libDir} changed while CodeMie was preparing to import from it. ` +
      'No file was changed; run the command again.'
    );
  }
}

/** The user's profile to restore on disconnect: the one applied now, or the one kept from an earlier connect when CodeMie's is applied. */
function previousAppliedOf(
  library: Library,
  kinds: Map<string, ProfileKind>,
  profileId: string,
  record: DesktopState | null
): string | null {
  const appliedId = appliedConfigId(library.meta);
  if (appliedId === undefined) return null;
  if (appliedId !== profileId) return kinds.get(appliedId) === 'user' ? appliedId : null;
  const kept = record?.previousAppliedId ?? null;
  return kept !== null && kinds.get(kept) === 'user' ? kept : null;
}

/** Writes each step in order; a failure names the files already written. */
async function writeInOrder(steps: [string, unknown][], metaPath: string): Promise<void> {
  const written: string[] = [];
  for (const [path, data] of steps) {
    try {
      await writeJsonFileAtomic(path, data);
      written.push(path);
    } catch (error) {
      const done = written.length > 0 ? ` Already written: ${written.join(', ')}.` : ' Nothing was written before it.';
      throw new ConfigurationError(`Could not write ${path}: ${describeError(error)}.${done} Claude Desktop's applied profile is unchanged unless ${metaPath} was written.`);
    }
  }
}

function withCodemieEntry(meta: ConfigMeta, profileId: string): ConfigMeta {
  const entries = entriesOf(meta);
  return {
    ...meta,
    appliedId: profileId,
    entries: entries.some((entry) => entry.id === profileId) ? entries : [...entries, { id: profileId, name: CODEMIE_PROFILE_NAME }],
  };
}

/**
 * Applies the CodeMie profile to Desktop's library, from one fresh strict read taken under the caller's lock: the
 * library is re-read, `appliedId` and `previousAppliedId` are recomputed from that copy, and a source profile whose
 * hash changed since it was listed aborts with nothing written. Writes the profile file, then the state record, then
 * `_meta.json` last, so an index that points at a profile is only written once the profile and record exist. An existing
 * CodeMie profile is reused (never duplicated); `_meta.json` keeps every unknown field and every other entry. A failed
 * write names the files already written. The caller holds {@link withDesktopLock}.
 */
export async function applyCodemieProfile(args: ApplyArgs): Promise<{ profileId: string; previousAppliedId: string | null }> {
  const localKey = args.localKey ?? (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  const stored = await readDesktopState();
  const record = stored !== null && stored.baseDir === args.baseDir ? stored : null;

  const library = await readLibrary(args.baseDir, localKey);
  assertSourceUnchanged(library, args.sourceHash);
  const kinds = classifyAll(library, record, localKey);

  const profileId = resolveCodemieId(args, library, kinds, record);
  const profileFile = profilePath(library.libDir, profileId);
  const previousAppliedId = previousAppliedOf(library, kinds, profileId, record);

  const known = new Set([...args.state.legacyProfiles, ...(record?.legacyProfiles ?? [])].map((entry) => entry.id));
  const nextState: DesktopState = {
    version: 1,
    baseDir: args.baseDir,
    codemieProfileId: profileId,
    applied: true,
    previousAppliedId,
    sourceProfile: args.state.sourceProfile,
    imported: args.state.imported,
    legacyProfiles: mergeLegacy(args.state.legacyProfiles, record?.legacyProfiles ?? [], discoverLegacy(library, kinds, known)),
  };

  const metaPath = join(library.libDir, '_meta.json');
  await writeInOrder(
    [[profileFile, args.profile], [getDesktopStatePath(), nextState], [metaPath, withCodemieEntry(library.meta, profileId)]],
    metaPath
  );
  return { profileId, previousAppliedId };
}

export type RestoreOutcome =
  /** CodeMie's profile was applied and the user's previous profile is applied again. */
  | 'restored'
  /** CodeMie's profile was applied; nothing restorable, so no profile is applied now. */
  | 'cleared'
  /** Another profile was applied; Desktop was left as it is. */
  | 'left-as-is'
  /** The recorded profile is no longer CodeMie's; it was dropped from the record and no Desktop file changed. */
  | 'record-dropped'
  /** No record and no name-adopted CodeMie profile applied; the caller's in-place remover handles legacy profiles. */
  | 'no-record';

export interface RestoreResult {
  /** The name of the profile applied after the call; null when none is. Raw: shown through `displayName`. */
  applied: string | null;
  restored: boolean;
  outcome: RestoreOutcome;
  imported: DesktopState['imported'];
  source: DesktopState['sourceProfile'];
}

const NOTHING_IMPORTED: DesktopState['imported'] = { mcp: [], marketplaces: [], settings: [] };
const NO_RECORD: RestoreResult = { applied: null, restored: false, outcome: 'no-record', imported: NOTHING_IMPORTED, source: null };

function nameOf(library: Library, id: string | undefined): string | null {
  return id === undefined ? null : (library.profiles.get(id)?.name ?? null);
}

async function writeOne(path: string, data: unknown): Promise<void> {
  try {
    await writeJsonFileAtomic(path, data);
  } catch (error) {
    throw new ConfigurationError(`Could not write ${path}: ${describeError(error)}. Nothing else was written.`);
  }
}

/** The library for a restore; a library that cannot be read is left to the in-place remover unless a record names a profile. */
async function readLibraryForRestore(baseDir: string, key: string, record: DesktopState | null): Promise<Library | null> {
  try {
    return await readLibrary(baseDir, key);
  } catch (error) {
    if (record === null || record.codemieProfileId === null) {
      logger.debug('[claude-desktop] Desktop library not readable for disconnect; left to the in-place remover', ...sanitizeLogArgs(error));
      return null;
    }
    throw error;
  }
}

/** No record: only the applied profile adopted by the exact name "CodeMie Proxy" is handled (cleared; nothing is known to restore). */
async function restoreByName(library: Library, kinds: Map<string, ProfileKind>): Promise<RestoreResult> {
  const appliedId = appliedConfigId(library.meta);
  if (appliedId === undefined || kinds.get(appliedId) !== 'codemie') return NO_RECORD;
  const { appliedId: _cleared, ...rest } = library.meta;
  await writeOne(join(library.libDir, '_meta.json'), rest);
  return { applied: null, restored: false, outcome: 'cleared', imported: NOTHING_IMPORTED, source: null };
}

async function restoreByRecord(
  library: Library,
  kinds: Map<string, ProfileKind>,
  record: DesktopState & { codemieProfileId: string }
): Promise<RestoreResult> {
  const appliedId = appliedConfigId(library.meta);
  const codemieId = record.codemieProfileId;
  const statePath = getDesktopStatePath();
  if (kinds.get(codemieId) !== 'codemie') {
    logger.debug('[claude-desktop] The recorded CodeMie profile is gone or no longer CodeMie\'s; dropped from the record');
    await writeOne(statePath, { ...record, codemieProfileId: null, applied: false });
    return { applied: nameOf(library, appliedId), restored: false, outcome: 'record-dropped', imported: record.imported, source: record.sourceProfile };
  }

  const base = { imported: record.imported, source: record.sourceProfile };
  if (appliedId !== codemieId) {
    if (record.applied) await writeOne(statePath, { ...record, applied: false });
    return { applied: nameOf(library, appliedId), restored: false, outcome: 'left-as-is', ...base };
  }

  const previous = record.previousAppliedId;
  const restorable = previous !== null && previous !== codemieId && kinds.get(previous) === 'user';
  const metaPath = join(library.libDir, '_meta.json');
  if (restorable) {
    await writeOne(metaPath, { ...library.meta, appliedId: previous });
  } else {
    const { appliedId: _cleared, ...rest } = library.meta;
    await writeOne(metaPath, rest);
  }
  await writeOne(statePath, { ...record, applied: false });
  return restorable
    ? { applied: nameOf(library, previous), restored: true, outcome: 'restored', ...base }
    : { applied: null, restored: false, outcome: 'cleared', ...base };
}

/**
 * Disconnect for the record path, from one fresh strict read taken under the exclusive lock. Never trusts the record's
 * `applied` (apply writes the record before `_meta.json`): what is applied now is read from `_meta.json`. The CodeMie
 * profile file, its index entry and every other `_meta.json` field are never touched.
 *
 * - The record's profile still passes `classify` and is the applied one: `appliedId` re-points to `previousAppliedId`
 *   when that profile is still the user's, else it is cleared; `_meta.json` is written first, the record second.
 * - Another profile (or none) is applied: Desktop is left as it is; only `applied: false` is written.
 * - The record's profile no longer passes `classify`: dropped from the record; no Desktop file changes.
 * - No record: only a profile that is applied and adopted by the exact name "CodeMie Proxy" is handled here (cleared;
 *   nothing is known to restore and no record is made); anything else is `no-record` for the caller's in-place remover.
 *
 * The record and the managed-MCP state are kept so a reconnect reuses the profile. The caller does not hold the lock.
 */
export async function restoreUserProfile(baseDir: string, localKey?: string): Promise<RestoreResult> {
  const key = localKey ?? (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  return withDesktopLock(async () => {
    const stored = await readDesktopState();
    const record = stored !== null && stored.baseDir === baseDir ? stored : null;
    const library = await readLibraryForRestore(baseDir, key, record);
    if (library === null) return NO_RECORD;

    const kinds = classifyAll(library, record, key);
    if (record === null || record.codemieProfileId === null) return restoreByName(library, kinds);
    return restoreByRecord(library, kinds, { ...record, codemieProfileId: record.codemieProfileId });
  });
}
