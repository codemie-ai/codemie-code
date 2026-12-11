/**
 * Claude Desktop's profile library, written: the exclusive lock connect and disconnect share, the state record of
 * which profile is CodeMie's (names, ids and host:port only; never a key or a setting value), and the strict apply of
 * the CodeMie profile. Every write goes through `writeJsonFileAtomic`; every profile id becomes a path only through
 * `profilePath`. Nothing CodeMie-specific is ever written into Desktop's own files.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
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
import {
  configIdOfPath,
  getManagedMcpStatePath,
  resolveCodeMieDesktopConfig,
  withDesktopConfigLock,
} from './desktop.js';
import { surveyLibrary } from './desktop-survey.js';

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
  /**
   * The entry the orchestrator resolved before its provider-settings gate (`getCodeMieDesktopConfigPath`). A pin, not an
   * order: when upstream's resolver now finds another CodeMie entry, nothing is written and the command is run again.
   */
  targetConfigPath?: string;
  /** Called once the target is chosen and checked, before the first file is written (the managed-MCP write-ahead). */
  beforeWrite?: (profileId: string) => Promise<void>;
  /** Called when every file is written (the managed-MCP marker narrows to the exact set). */
  afterWrite?: (profileId: string) => Promise<void>;
  /** Called when a write failed, before the error goes on (the marker goes back to what it was). */
  onFailure?: (profileId: string) => Promise<void>;
}

const STATE_FILE = 'desktop-profile-state.json';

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

/**
 * Runs `fn` holding the one Desktop-config lock (`withDesktopConfigLock`, next to the managed-MCP marker). Connect,
 * disconnect and the in-place `removeDesktopConfig` all take it, so no two of them change Desktop's files at once. Not re-entrant.
 */
export function withDesktopLock<T>(fn: () => Promise<T>): Promise<T> {
  return withDesktopConfigLock(getManagedMcpStatePath(), fn);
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

/**
 * The id the CodeMie profile is written under: an explicit one; else the record's profile while it still passes
 * `classify`; else upstream's resolver (the entry named "CodeMie Proxy", the applied entry when it is positively
 * CodeMie's, else a new id), honouring the pin the orchestrator took earlier. Connect asks it too.
 */
export async function resolveCodemieId(
  args: Pick<ApplyArgs, 'profileId' | 'targetConfigPath'>,
  library: Library,
  kinds: Map<string, ProfileKind>,
  record: DesktopState | null,
  localKey: string
): Promise<string> {
  if (args.profileId !== null) {
    profilePath(library.libDir, args.profileId);
    if (library.profiles.has(args.profileId) && kinds.get(args.profileId) !== 'codemie') {
      throw new ConfigurationError(
        `Claude Desktop profile ${JSON.stringify(args.profileId)} in ${library.libDir} is not CodeMie's; it was not overwritten. No file was changed.`
      );
    }
    return args.profileId;
  }
  const pinnedId = configIdOfPath(library.libDir, args.targetConfigPath);
  if (pinnedId !== undefined) {
    const current = await resolveCodeMieDesktopConfig(library.libDir, library.meta, localKey);
    if (!current.isNew && current.configId !== pinnedId) {
      throw new ConfigurationError('Claude Desktop configuration changed while connecting; run the command again. No file was changed.');
    }
  }
  const recorded = record?.codemieProfileId ?? null;
  if (recorded !== null && kinds.get(recorded) === 'codemie') return recorded;
  if (recorded !== null) {
    logger.debug('[claude-desktop] The recorded CodeMie profile is gone or no longer CodeMie\'s; the resolver picks the entry');
  }
  const target = await resolveCodeMieDesktopConfig(library.libDir, library.meta, localKey, pinnedId);
  // Upstream's resolver takes any entry named "CodeMie Proxy". One that is a user's own gateway (or any profile CodeMie
  // did not write) is never rewritten (story AC9): the profile CodeMie writes is a new one, beside it.
  if (library.profiles.has(target.configId) && kinds.get(target.configId) !== 'codemie') return randomUUID();
  return target.configId;
}

/**
 * Every profile's kind, one rule for connect, apply and disconnect: `classify` (the record's id first, whatever the
 * profile's host list; then the name "CodeMie Proxy"; then the shape connect writes, which makes an unrecorded loopback
 * profile legacy). Upstream's finder is not used to promote a legacy profile: it would adopt and rewrite, in place, an
 * applied sealed-key profile of the written shape, while story AC17 leaves such a profile unchanged and never offers it
 * as a source or a restore target. The finder still decides which entry CodeMie writes (see `resolveCodemieId`).
 */
export function classifyAll(library: Library, record: DesktopState | null, localKey: string): Map<string, ProfileKind> {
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
export async function applyCodemieProfile(
  args: ApplyArgs
): Promise<{ profileId: string; previousAppliedId: string | null; switchedFrom?: string }> {
  const localKey = args.localKey ?? (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  const stored = await readDesktopState();
  const record = stored !== null && stored.baseDir === args.baseDir ? stored : null;

  const library = await readLibrary(args.baseDir, localKey);
  assertSourceUnchanged(library, args.sourceHash);
  const kinds = classifyAll(library, record, localKey);

  const profileId = await resolveCodemieId(args, library, kinds, record, localKey);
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
  await args.beforeWrite?.(profileId);
  try {
    await writeInOrder(
      [[profileFile, args.profile], [getDesktopStatePath(), nextState], [metaPath, withCodemieEntry(library.meta, profileId)]],
      metaPath
    );
  } catch (error) {
    await args.onFailure?.(profileId);
    throw error;
  }
  await args.afterWrite?.(profileId);
  const appliedBefore = appliedConfigId(library.meta);
  const switchedFrom = appliedBefore !== undefined && appliedBefore !== profileId
    ? entriesOf(library.meta).find((entry) => entry?.id === appliedBefore)?.name
    : undefined;
  return switchedFrom === undefined ? { profileId, previousAppliedId } : { profileId, previousAppliedId, switchedFrom };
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
  /** Profile files in the library that cannot be read (set by `restoreUserProfile`, never for `no-record`). */
  unreadable?: string[];
  /** The user's own readable profiles, for the hint when none is applied. */
  userProfiles?: string[];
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

/**
 * The library for a restore, opening only the applied, recorded and previous profiles (an unrelated corrupt one must not
 * block a disconnect). A previous profile that cannot be read is not opened: it is then not restorable, so the index is
 * cleared instead. A library that cannot be read is left to the in-place remover unless a record names a profile.
 */
async function readLibraryForRestore(baseDir: string, key: string, record: DesktopState | null): Promise<Library | null> {
  const open = (withPrevious: boolean) =>
    readLibrary(baseDir, key, (id, meta) => id === appliedConfigId(meta) || id === record?.codemieProfileId || (withPrevious && id === record?.previousAppliedId));
  try {
    try {
      return await open(true);
    } catch (error) {
      if (record?.previousAppliedId == null) throw error;
      logger.debug('[claude-desktop] Previously applied profile not readable; not restorable', ...sanitizeLogArgs(error));
      return await open(false);
    }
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
    const result = record === null || record.codemieProfileId === null
      ? await restoreByName(library, kinds)
      : await restoreByRecord(library, kinds, { ...record, codemieProfileId: record.codemieProfileId });
    return result.outcome === 'no-record' ? result : { ...result, ...(await surveyLibrary(baseDir, key, record)) };
  });
}
