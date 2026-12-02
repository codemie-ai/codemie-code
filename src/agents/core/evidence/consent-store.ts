import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { rawProjectHeader } from '@/utils/header-value.js';
import { canonicalizePath, comparable, isPathInside } from '@/agents/core/project-allowlist.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { atomicReplace } from './record-store.js';
import { answerRef, readAnswer, type ConsentAnswer } from './project-consent.js';

/*
 * Explicit work consent: user-local, revocable, never in a repo, profile or workspace config. Two sources, one rule:
 * 1. The answers record (`project-consent.ts`): one yes or no per project + environment + owner, valid in every
 *    folder. An answer there always wins, and a stored no is checked before any entry below. An unreadable answers
 *    file is unknown, never a yes.
 * 2. This store (`work-consent.json`, the older CLIs' format), read only while the key has no answer: one entry per
 *    (owner, backend, canonical folder, project), or the all-folders entry. For the chosen project (`proxyProject`)
 *    only the all-folders entry counts; for any other project the entries count as they always did.
 * Unreadable or unknown-version store = no consent. Written only by the explicit connect action; removed by
 * disconnect. The lookups never write either file.
 */

const STORE_VERSION = 1;

export interface ConsentEntry {
  owner_hash: string;
  api_identity: string;
  project: string;
  /** Canonical folder; every descendant folder resolving to the project is covered. */
  folder: string;
  /**
   * Connection incarnation, random per actual connect. Disconnect + reconnect gets a new one, so a session that froze an
   * earlier connection's reference is never authorized by the new one.
   */
  id: string;
  /** Unix ms of the connect; absent on entries written by older builds. */
  connected_at?: number;
  /**
   * User-wide consent: covers every folder and every project of this owner and backend. `project` and `folder` hold
   * the `ALL_FOLDERS` sentinel so older builds, which check only those strings, load the store and never match it.
   */
  all_folders?: true;
}

/** `project` and `folder` of the all-folders entry. */
export const ALL_FOLDERS = '*';

export interface ConsentScope {
  owner_hash: string;
  api_identity: string;
  project: string;
  /**
   * `project` is the proxy profile's analytics project (the record's `po: 'p'`, a `proxy`-origin pin), the destination
   * the user chose with `codemie proxy connect`, not the folder's. Consent for it is per project: the answers record,
   * else (no answer yet) the all-folders entry. Folder entries never count for it.
   */
  proxyProject?: boolean;
}

type Loaded = { kind: 'ok'; entries: ConsentEntry[] } | { kind: 'unreadable' };

export function consentStorePath(): string {
  return getCodemiePath('work-consent.json');
}

const sameProject = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Stable, path-free reference frozen into the evidence record; changes with any of its parts and with each reconnect. */
export function consentRef(e: ConsentEntry): string {
  const h = createHash('sha256');
  const parts = [e.all_folders === true ? ALL_FOLDERS : comparable(e.folder), e.api_identity, e.owner_hash, e.project.trim().toLowerCase(), e.id];
  for (const p of parts) h.update(`${p.length}:${p}|`);
  return h.digest('hex').slice(0, 16);
}

function validEntry(v: unknown): v is ConsentEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  if (typeof e.id !== 'string' || !/^[0-9a-f]{16}$/.test(e.id)) return false;
  if (!['owner_hash', 'api_identity', 'project', 'folder'].every((k) => typeof e[k] === 'string' && (e[k] as string).length > 0)) return false;
  if (e.all_folders === undefined) return true;
  return e.all_folders === true && e.project === ALL_FOLDERS && e.folder === ALL_FOLDERS;
}

/** Same connection target (not incarnation): owner, backend, project and canonical folder. */
const sameTarget = (a: ConsentEntry, b: ConsentEntry): boolean =>
  (a.all_folders === true) === (b.all_folders === true) &&
  a.owner_hash === b.owner_hash && a.api_identity === b.api_identity && sameProject(a.project, b.project) && comparable(a.folder) === comparable(b.folder);

async function load(): Promise<Loaded> {
  let raw: string;
  try {
    raw = await readFile(consentStorePath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'ok', entries: [] } : { kind: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.entries) || !parsed.entries.every(validEntry)) {
      return { kind: 'unreadable' };
    }
    return { kind: 'ok', entries: parsed.entries as ConsentEntry[] };
  } catch {
    return { kind: 'unreadable' };
  }
}

async function save(entries: ConsentEntry[]): Promise<void> {
  await mkdir(dirname(consentStorePath()), { recursive: true });
  await atomicReplace(consentStorePath(), JSON.stringify({ version: STORE_VERSION, entries }, null, 2));
}

/**
 * Whether the entry grants consent for the scope's project: a folder entry for its own project (never for a
 * proxy-profile project), or the all-folders entry for any project. The all-folders entry never covers a project whose
 * name cannot travel as a raw header (a frozen reference would stop the session at send time; a grant for such a
 * project is refused too).
 */
const scopeMatches = (e: ConsentEntry, s: ConsentScope): boolean =>
  e.owner_hash === s.owner_hash &&
  e.api_identity === s.api_identity &&
  (e.all_folders === true
    ? rawProjectHeader(s.project) !== undefined
    : s.proxyProject !== true && sameProject(e.project, s.project));

/** The scope's answer in the answers record: an answer, `none`, or `unreadable`. */
const answerFor = (s: ConsentScope): Promise<ConsentAnswer | 'none' | 'unreadable'> =>
  readAnswer({ owner_hash: s.owner_hash, api_identity: s.api_identity, project: s.project });

/** The all-folders entry covers every folder; any other entry covers its folder and the folders below it. */
const coversFolder = (e: ConsentEntry, canonicalCwd: string): boolean => e.all_folders === true || isPathInside(canonicalCwd, e.folder);

/** A consent lookup that keeps "no entry" apart from "the store could not be read". */
export type ConsentLookup = { kind: 'found'; ref: string; connectedAt?: number } | { kind: 'none' } | { kind: 'unknown' };

/**
 * The consent for this owner, backend, project and folder. An answer in the answers record wins (a yes is `found` in
 * any folder, a no is `none`); without one, the entry that grants it (the folder or an ancestor of it is connected):
 * `found`, `none` when no entry grants it, `unknown` when either store or the folder could not be read. Without `cwd`
 * (the session's folder is not known) only the all-folders entry can grant it. Never throws.
 */
export async function lookupConsent(scope: ConsentScope, cwd: string | undefined): Promise<ConsentLookup> {
  if (!scope.project.trim()) return { kind: 'none' };
  try {
    const answer = await answerFor(scope);
    if (answer === 'unreadable') return { kind: 'unknown' };
    if (answer !== 'none') return answer.answer === 'yes' ? { kind: 'found', ref: answerRef(answer), connectedAt: answer.answered_at } : { kind: 'none' };
    const store = await load();
    if (store.kind !== 'ok') return { kind: 'unknown' };
    const canonicalCwd = cwd === undefined ? undefined : await canonicalizePath(cwd);
    const covering = store.entries.filter(
      (e) => scopeMatches(e, scope) && (canonicalCwd === undefined ? e.all_folders === true : coversFolder(e, canonicalCwd))
    );
    // A folder-bound entry for the project wins, then the all-folders entry.
    const entry = covering.find((e) => e.all_folders !== true) ?? covering[0];
    if (!entry) return { kind: 'none' };
    return { kind: 'found', ref: consentRef(entry), ...(typeof entry.connected_at === 'number' && { connectedAt: entry.connected_at }) };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * The reference of the entry that grants consent for this owner, backend, project and folder, else undefined.
 * Never throws; any doubt is no consent.
 */
export async function resolveConsent(scope: ConsentScope, cwd: string): Promise<string | undefined> {
  const found = await lookupConsent(scope, cwd);
  return found.kind === 'found' ? found.ref : undefined;
}

/**
 * Whether the consent a record froze is still in force for this scope. With an answer in the answers record only that
 * answer counts: a yes holds for its own reference (any folder), a no revokes every reference. Without one, whether
 * the entry is still connected (and, with `cwd`, still covers that folder). `holds`, `revoked`, or `unknown` when
 * either store or the folder could not be read. Never throws.
 */
export async function consentStatus(ref: string, scope: ConsentScope, cwd?: string): Promise<'holds' | 'revoked' | 'unknown'> {
  if (!scope.project.trim()) return 'revoked';
  try {
    const answer = await answerFor(scope);
    if (answer === 'unreadable') return 'unknown';
    if (answer !== 'none') return answer.answer === 'yes' && answerRef(answer) === ref ? 'holds' : 'revoked';
    const store = await load();
    if (store.kind !== 'ok') return 'unknown';
    const canonicalCwd = cwd === undefined ? undefined : await canonicalizePath(cwd);
    const holds = store.entries.some(
      (e) => scopeMatches(e, scope) && consentRef(e) === ref && (canonicalCwd === undefined || coversFolder(e, canonicalCwd))
    );
    return holds ? 'holds' : 'revoked';
  } catch {
    return 'unknown';
  }
}

/** Whether the entry a record froze is still connected for this scope; any doubt is false. */
export async function consentHolds(ref: string, scope: ConsentScope, cwd?: string): Promise<boolean> {
  return (await consentStatus(ref, scope, cwd)) === 'holds';
}

/** Roots, the home directory and any ancestor of it are too broad to connect. */
export async function assertConnectableFolder(canonical: string): Promise<void> {
  const home = await canonicalizePath(homedir());
  if (dirname(canonical) === canonical || isPathInside(home, canonical)) {
    throw new ConfigurationError(
      'Refusing to connect a filesystem root, your home directory or one of its parents. Choose a specific project folder.'
    );
  }
}

/** Serializes every load-modify-save of the store across processes (a concurrent revoke must not be undone by a connect). */
async function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = await acquirePidLock(`${consentStorePath()}.lock`, { mode: 'wait', budgetMs: 10_000 });
  if (!lock) throw new ConfigurationError('The work-consent store is busy and was not changed. Retry in a moment.');
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

/** Adds (idempotently) the entry; returns the canonical folder. Refuses to overwrite an unreadable store. */
export async function connectFolder(scope: ConsentScope, folder: string): Promise<string> {
  const canonical = await canonicalizePath(folder);
  await assertConnectableFolder(canonical);
  if (!scope.project.trim()) throw new ConfigurationError('A CodeMie project is required to connect a folder.');
  return withStoreLock(async () => {
    const store = await load();
    if (store.kind !== 'ok') {
      throw new ConfigurationError(`The work-consent store is unreadable and was not changed: ${consentStorePath()}. Fix or delete it, then retry.`);
    }
    const entry: ConsentEntry = { ...scope, project: scope.project.trim(), folder: canonical, id: randomBytes(8).toString('hex'), connected_at: Date.now() };
    if (!store.entries.some((e) => sameTarget(e, entry))) await save([...store.entries, entry]);
    return canonical;
  });
}

/** Adds (idempotently) the all-folders entry for this owner and backend. Refuses to overwrite an unreadable store. */
export async function connectAllFolders(scope: Omit<ConsentScope, 'project'>): Promise<void> {
  await withStoreLock(async () => {
    const store = await load();
    if (store.kind !== 'ok') {
      throw new ConfigurationError(`The work-consent store is unreadable and was not changed: ${consentStorePath()}. Fix or delete it, then retry.`);
    }
    const entry: ConsentEntry = {
      owner_hash: scope.owner_hash,
      api_identity: scope.api_identity,
      project: ALL_FOLDERS,
      folder: ALL_FOLDERS,
      all_folders: true,
      id: randomBytes(8).toString('hex'),
      connected_at: Date.now(),
    };
    if (!store.entries.some((e) => sameTarget(e, entry))) await save([...store.entries, entry]);
  });
}

/** Removes the all-folders entry of this owner and backend (folder entries are not touched). Returns how many were removed. */
export async function disconnectAllFolders(scope: Omit<ConsentScope, 'project'>): Promise<number> {
  return withStoreLock(async () => {
    const store = await load();
    if (store.kind !== 'ok') {
      throw new ConfigurationError(`The work-consent store is unreadable and was not changed: ${consentStorePath()}. Fix or delete it, then retry.`);
    }
    const kept = store.entries.filter((e) => !(e.all_folders === true && e.owner_hash === scope.owner_hash && e.api_identity === scope.api_identity));
    const removed = store.entries.length - kept.length;
    if (removed > 0) await save(kept);
    return removed;
  });
}

/** Removes the folder's entries for this owner and backend (any project). Returns how many were removed. */
export async function disconnectFolder(scope: Omit<ConsentScope, 'project'>, folder: string): Promise<number> {
  const canonical = await canonicalizePath(folder);
  return withStoreLock(async () => {
    const store = await load();
    if (store.kind !== 'ok') {
      throw new ConfigurationError(`The work-consent store is unreadable and was not changed: ${consentStorePath()}. Fix or delete it, then retry.`);
    }
    const kept = store.entries.filter(
      (e) => !(e.all_folders !== true && e.owner_hash === scope.owner_hash && e.api_identity === scope.api_identity && comparable(e.folder) === comparable(canonical))
    );
    const removed = store.entries.length - kept.length;
    if (removed > 0) await save(kept);
    return removed;
  });
}

/** The consent entries of one owner and backend, or `unreadable` when the store cannot be read (never "none"). */
export type ConsentList = { kind: 'ok'; entries: ConsentEntry[] } | { kind: 'unreadable' };

/**
 * The entries of this owner and backend, whatever the project: the same scope `disconnectFolder` acts on, so every
 * listed entry is one the signed-in account can revoke. Never throws.
 */
export async function listConsents(scope: Omit<ConsentScope, 'project'>): Promise<ConsentList> {
  const store = await load();
  if (store.kind !== 'ok') return store;
  return {
    kind: 'ok',
    entries: store.entries.filter((e) => e.owner_hash === scope.owner_hash && e.api_identity === scope.api_identity),
  };
}

/** Entries of this owner and backend that still cover the folder (the folder itself or an ancestor), whatever the project. */
export async function coveringEntries(scope: Omit<ConsentScope, 'project'>, folder: string): Promise<ConsentEntry[]> {
  const store = await load();
  if (store.kind !== 'ok') return [];
  const canonical = await canonicalizePath(folder);
  return store.entries.filter(
    (e) => e.owner_hash === scope.owner_hash && e.api_identity === scope.api_identity && coversFolder(e, canonical)
  );
}
