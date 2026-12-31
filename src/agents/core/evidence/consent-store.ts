import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { rawProjectHeader } from '@/utils/header-value.js';
import { canonicalizePath, comparable, isPathInside } from '@/agents/core/project-allowlist.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { atomicReplace } from './record-store.js';
import { readBackgroundChoice, readIngestConsentGeneration } from '@/agents/core/analytics-destination/stored-destination.js';
import { RECEIVER_OWNER_HASH, apiIdentity } from './api-identity.js';
import { answerRef, readAnswer, type ConsentAnswer } from './project-consent.js';

/*
 * Explicit work consent: user-local, revocable, never in a repo, profile or workspace config. Two sources, one rule:
 * 1. The answers record (`project-consent.ts`): one yes or no per project + environment + owner, valid in every
 *    folder. An answer there always wins, and a stored no is checked before any entry below. An unreadable answers
 *    file is unknown, never a yes.
 * 2. This store (`work-consent.json`, the older CLIs' format): one entry per (owner, backend, canonical folder,
 *    project), or the all-folders entry. A new session reads it only while the key has no answer: for the chosen
 *    project (`proxyProject`) only the all-folders entry gives it consent, for any other project a folder entry of
 *    that project does too. A running session keeps the entry it froze while that entry is stored (`consentStatus`).
 * An unreadable or unknown-version store gives a new session no consent and leaves a running one unknown, which is
 * never a stop. This CLI never adds an entry (older CLIs wrote them); a revoke removes them. The lookups never write
 * either file.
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
   * the user chose with `codemie proxy connect`, not the folder's. A new session of it gets its consent per project:
   * the answers record, else (no answer yet) the all-folders entry, never a folder entry. The flag decides that
   * lookup alone; the re-check of a frozen reference does not read it.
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
 * Whether the entry grants consent for the scope's project: a folder entry for its own project, or the all-folders
 * entry for any project. The all-folders entry never covers a project whose name cannot travel as a raw header (a
 * frozen reference would stop the session at send time; a grant for such a project is refused too).
 */
const scopeMatches = (e: ConsentEntry, s: ConsentScope): boolean =>
  e.owner_hash === s.owner_hash &&
  e.api_identity === s.api_identity &&
  (e.all_folders === true ? rawProjectHeader(s.project) !== undefined : sameProject(e.project, s.project));

/** The scope's answer in the answers record: an answer, `none`, or `unreadable`. */
const answerFor = (s: ConsentScope): Promise<ConsentAnswer | 'none' | 'unreadable'> =>
  s.owner_hash === RECEIVER_OWNER_HASH
    ? ingestAnswerFor(s)
    : readAnswer({ owner_hash: s.owner_hash, api_identity: s.api_identity, project: s.project });

/**
 * The receiver-owned scope's answer: the ingest record's `consent` for its own project and ingest URL, never
 * `project-consent.json`. Its incarnation is the persisted revocation generation for `(ingestUrl, project)`, so it
 * stays stable across `disconnect -> connect` and `A -> B -> A` switches and changes only after an explicit `"no"`.
 */
async function ingestAnswerFor(s: ConsentScope): Promise<ConsentAnswer | 'none' | 'unreadable'> {
  const choice = await readBackgroundChoice();
  if (choice.kind === 'unreadable') return 'unreadable';
  if (choice.kind !== 'ingest') return 'none';
  const { ingestUrl, project, consent, savedAt } = choice.value;
  if (!consent || project === undefined || !sameProject(project, s.project) || apiIdentity(ingestUrl) !== s.api_identity) return 'none';
  const generation = await readIngestConsentGeneration(ingestUrl, project);
  if (generation === 'unreadable') return 'unreadable';
  return { owner_hash: s.owner_hash, api_identity: s.api_identity, project: s.project, answer: consent, id: String(generation), answered_at: savedAt };
}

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
      (e) =>
        scopeMatches(e, scope) &&
        (e.all_folders === true || scope.proxyProject !== true) &&
        (canonicalCwd === undefined ? e.all_folders === true : coversFolder(e, canonicalCwd))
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
 * Whether the consent a record froze is still in force for this scope. A no revokes every reference; a yes holds for
 * its own reference in any folder. Any other reference holds only while its entry is stored for the scope's owner and
 * backend: an all-folders entry while it grants the project; a folder entry, whatever project it names and in any
 * folder, under a yes or beside an all-folders entry that grants the project. With neither, a folder entry of the
 * scope's own project holds inside its folder (and with no `cwd`) and is `revoked` outside it, and a folder entry of
 * another project is `unknown`: it gives this project no consent, yet nothing was withdrawn, so the session waits for
 * the project's answer. `unknown` too when either store could not be read. Never throws.
 */
export async function consentStatus(ref: string, scope: ConsentScope, cwd?: string): Promise<'holds' | 'revoked' | 'unknown'> {
  if (!scope.project.trim()) return 'revoked';
  try {
    const answer = await answerFor(scope);
    if (answer === 'unreadable') return 'unknown';
    if (answer !== 'none' && answer.answer === 'no') return 'revoked';
    if (answer !== 'none' && answerRef(answer) === ref) return 'holds';
    const store = await load();
    if (store.kind !== 'ok') return 'unknown';
    const mine = store.entries.filter((e) => e.owner_hash === scope.owner_hash && e.api_identity === scope.api_identity);
    const entry = mine.find((e) => consentRef(e) === ref);
    if (!entry) return 'revoked';
    if (entry.all_folders === true) return scopeMatches(entry, scope) ? 'holds' : 'revoked';
    if (answer !== 'none') return 'holds';
    if (mine.some((e) => e.all_folders === true && scopeMatches(e, scope))) return 'holds';
    if (!sameProject(entry.project, scope.project)) return 'unknown';
    return cwd === undefined || coversFolder(entry, await canonicalizePath(cwd)) ? 'holds' : 'revoked';
  } catch {
    return 'unknown';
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
