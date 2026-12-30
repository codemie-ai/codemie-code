import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { atomicReplace } from '@/agents/core/evidence/record-store.js';
import { validIngestHeaders, type IngestHeaders } from './ingest-headers.js';
import { normalizeIngestUrl } from './spool-segment.js';

/*
 * The stored destination: the one background destination of the machine, kept user-local (never in a repo or profile).
 * Three kinds: a CodeMie project (version 1, written by proxy connect, and over the local folder by proxy start |
 * restart --profile), the local folder (version 2, `kind` `local-folder`, written by sync install) or an ingest URL
 * (version 3, `kind` `ingest`, written by the credential-less proxy connect). Holds no
 * credentials, intake URL, key or daemon-start values; the ingest record may hold the static request headers the user
 * gave with `--ingest-header` (file mode 0600; shown by name only). An unreadable or unknown-version file, or one with a blank
 * field, is `unreadable`: readers never fall back, the writers never overwrite.
 */

const STORE_VERSION = 1;
const LOCAL_FOLDER_VERSION = 2;
const LOCAL_FOLDER_KIND = 'local-folder';
const INGEST_VERSION = 3;
const INGEST_KIND = 'ingest';

/** Inclusive bounds for `--flush-interval-seconds` on an ingest destination. */
export const FLUSH_INTERVAL_MIN_SECONDS = 5;
export const FLUSH_INTERVAL_MAX_SECONDS = 3600;

/** The credential-less destination: an ingest URL the daemon sends to, with no CodeMie login. */
export interface IngestDestination {
  ingestUrl: string;
  project?: string;
  consent?: 'yes' | 'no';
  receiverAssignsOwner: boolean;
  /** Static request headers given with `--ingest-header`, sent on every request to the ingest URL. Never printed. */
  ingestHeaders?: IngestHeaders;
  /** Optional flush interval in seconds (`--flush-interval-seconds`, 5..3600); omitted keeps the 120s default. */
  flushIntervalSeconds?: number;
  savedAt: number;
}

export interface StoredDestination {
  project: string;
  environmentUrl: string;
  owner: string;
  /** The login-store address (the profile's `codeMieUrl`, else `baseUrl`). */
  loginUrl: string;
  savedAt: number;
}

export type StoredDestinationRead = { kind: 'stored'; value: StoredDestination } | { kind: 'none' } | { kind: 'unreadable' };

/** The machine's background choice: a CodeMie project, the local folder, an ingest URL, none, or a record that cannot be used. */
export type BackgroundChoice =
  | { kind: 'project'; value: StoredDestination }
  | { kind: 'local-folder' }
  | { kind: 'ingest'; value: IngestDestination }
  | { kind: 'none' }
  | { kind: 'unreadable' };

const STRING_KEYS = ['project', 'environmentUrl', 'owner', 'loginUrl'] as const;

/** The stored destination's file, for messages that name it. */
export function storedDestinationPath(): string {
  return getCodemiePath('background-destination.json');
}

/** Every record field connect sets is a non-blank string: a blank one names no destination. */
const nonBlank = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** Positive integer seconds in `[FLUSH_INTERVAL_MIN_SECONDS, FLUSH_INTERVAL_MAX_SECONDS]`. */
export function validFlushIntervalSeconds(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isSafeInteger(v) &&
    v >= FLUSH_INTERVAL_MIN_SECONDS &&
    v <= FLUSH_INTERVAL_MAX_SECONDS
  );
}

/** Parses a CLI `--flush-interval-seconds` string into a valid integer in `[5, 3600]`, or `null`. */
export function parseFlushIntervalSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return validFlushIntervalSeconds(n) ? n : null;
}

function validRecord(v: unknown): v is StoredDestination & { version: number } {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    r.version === STORE_VERSION &&
    STRING_KEYS.every((k) => nonBlank(r[k])) &&
    typeof r.savedAt === 'number' &&
    Number.isFinite(r.savedAt)
  );
}

function validLocalFolderRecord(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    r.version === LOCAL_FOLDER_VERSION &&
    r.kind === LOCAL_FOLDER_KIND &&
    typeof r.savedAt === 'number' &&
    Number.isFinite(r.savedAt)
  );
}

/** The ingest URL is plain http(s) with a host and no userinfo, query or fragment (including bare `?` or `#`). */
export function validIngestUrl(v: unknown): boolean {
  if (!nonBlank(v)) return false;
  const raw = v as string;
  if (raw.includes('?') || raw.includes('#')) return false;
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function parseIngestRecord(v: unknown): IngestDestination | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.version !== INGEST_VERSION || r.kind !== INGEST_KIND) return null;
  if (!validIngestUrl(r.ingestUrl) || typeof r.receiverAssignsOwner !== 'boolean') return null;
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt)) return null;
  if (r.project !== undefined && !nonBlank(r.project)) return null;
  if (r.consent !== undefined && r.consent !== 'yes' && r.consent !== 'no') return null;
  if (r.ingestHeaders !== undefined && !validIngestHeaders(r.ingestHeaders)) return null;
  if (r.flushIntervalSeconds !== undefined && !validFlushIntervalSeconds(r.flushIntervalSeconds)) return null;
  const value: IngestDestination = { ingestUrl: r.ingestUrl as string, receiverAssignsOwner: r.receiverAssignsOwner, savedAt: r.savedAt };
  if (r.project !== undefined) value.project = r.project as string;
  if (r.consent !== undefined) value.consent = r.consent;
  if (r.ingestHeaders !== undefined) value.ingestHeaders = r.ingestHeaders as IngestHeaders;
  if (r.flushIntervalSeconds !== undefined) value.flushIntervalSeconds = r.flushIntervalSeconds;
  return value;
}

/**
 * The one reader of the record's kind: `project` with the version-1 value, `local-folder`, `none` when no file exists,
 * `unreadable` for a file that cannot be read or parsed, has another version or an unknown kind. Never throws.
 */
export async function readBackgroundChoice(): Promise<BackgroundChoice> {
  let raw: string;
  try {
    raw = await readFile(storedDestinationPath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (validLocalFolderRecord(parsed)) return { kind: 'local-folder' };
    if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).version === INGEST_VERSION) {
      const ingest = parseIngestRecord(parsed);
      return ingest ? { kind: 'ingest', value: ingest } : { kind: 'unreadable' };
    }
    if (!validRecord(parsed)) return { kind: 'unreadable' };
    const { project, environmentUrl, owner, loginUrl, savedAt } = parsed;
    return { kind: 'project', value: { project, environmentUrl, owner, loginUrl, savedAt } };
  } catch {
    return { kind: 'unreadable' };
  }
}

/**
 * Reads the stored project destination: `stored` with its value, `none` when no file exists or the record is the
 * local folder, `unreadable` for a file that cannot be read or parsed or has another version (callers never fall back
 * to another source then). Never throws.
 */
export async function readStoredDestination(): Promise<StoredDestinationRead> {
  const choice = await readBackgroundChoice();
  if (choice.kind === 'project') return { kind: 'stored', value: choice.value };
  if (choice.kind === 'local-folder' || choice.kind === 'ingest') return { kind: 'none' };
  return choice;
}

/** The refusal of the writers for an unreadable record: its file, left as it is. */
export function unreadableRecordText(): string {
  return `The background destination record is unreadable and was not changed: ${storedDestinationPath()}. Fix or delete it, then retry.`;
}

/** Runs `write` under the record's pid-lock, refusing when the file on disk is unreadable. */
async function replaceRecord(write: (path: string, current: BackgroundChoice) => Promise<void>): Promise<void> {
  const path = storedDestinationPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquirePidLock(`${path}.lock`, { mode: 'wait', budgetMs: 10_000 });
  if (!lock) throw new ConfigurationError('The background destination store is busy and was not changed. Retry in a moment.');
  try {
    const current = await readBackgroundChoice();
    if (current.kind === 'unreadable') {
      throw new ConfigurationError(unreadableRecordText());
    }
    await write(path, current);
  } finally {
    await lock.release();
  }
}

/**
 * Saves this project as the background destination, over a project or a local-folder record. Refuses to overwrite an unreadable or
 * unknown-version file.
 */
export async function writeStoredDestination(value: Omit<StoredDestination, 'savedAt'>): Promise<void> {
  const blank = STRING_KEYS.filter((k) => !nonBlank(value[k]));
  if (blank.length > 0) {
    throw new ConfigurationError(`The background destination was not saved: ${blank.join(', ')} is empty.`);
  }
  const { project, environmentUrl, owner, loginUrl } = value;
  await replaceRecord((path) =>
    atomicReplace(path, JSON.stringify({ version: STORE_VERSION, project, environmentUrl, owner, loginUrl, savedAt: Date.now() }, null, 2))
  );
}

/**
 * Makes the local folder the background destination, over a project record too. Refuses to overwrite an unreadable or
 * unknown-version file.
 */
export async function writeLocalFolderDestination(): Promise<void> {
  await replaceRecord((path) =>
    atomicReplace(path, JSON.stringify({ version: LOCAL_FOLDER_VERSION, kind: LOCAL_FOLDER_KIND, savedAt: Date.now() }, null, 2))
  );
}

/** Whether two ingest destinations share the same canonical ingest URL, optional project (case-insensitive), and consent answer. */
function sameIngestConsentScope(a: IngestDestination, b: Omit<IngestDestination, 'savedAt'>): boolean {
  const sameProject =
    a.project === undefined && b.project === undefined
      ? true
      : a.project !== undefined && b.project !== undefined && a.project.trim().toLowerCase() === b.project.trim().toLowerCase();
  if (!sameProject || a.consent !== b.consent) return false;
  try {
    return apiIdentity(a.ingestUrl) === apiIdentity(b.ingestUrl);
  } catch {
    return a.ingestUrl === b.ingestUrl;
  }
}

/**
 * Makes the ingest URL the background destination, over any readable record. Refuses an invalid URL and an unreadable file.
 * Normalizes `ingestUrl` via {@link normalizeIngestUrl} so queue selection and outgoing requests always share one route base.
 * Preserves the previous `savedAt` when re-saving an ingest record with the same canonical `ingestUrl`, `project`, and
 * `consent`. When `consent` is `'no'`, bumps the persisted revocation generation for `(ingestUrl, project)` so sessions
 * frozen before the withdrawal stay revoked even if consent is later re-granted.
 */
export async function writeIngestDestination(v: Omit<IngestDestination, 'savedAt'>): Promise<void> {
  if (!validIngestUrl(v.ingestUrl)) {
    throw new ConfigurationError('The background destination was not saved: the ingest URL must be http(s) without credentials, query or fragment.');
  }
  if (v.ingestHeaders !== undefined && !validIngestHeaders(v.ingestHeaders)) {
    throw new ConfigurationError('The background destination was not saved: an ingest header is not valid.');
  }
  if (v.flushIntervalSeconds !== undefined && !validFlushIntervalSeconds(v.flushIntervalSeconds)) {
    throw new ConfigurationError(
      `The background destination was not saved: flushIntervalSeconds must be an integer between ${FLUSH_INTERVAL_MIN_SECONDS} and ${FLUSH_INTERVAL_MAX_SECONDS}.`
    );
  }
  const normalizedUrl = normalizeIngestUrl(v.ingestUrl);
  const normalized: Omit<IngestDestination, 'savedAt'> = { ...v, ingestUrl: normalizedUrl };
  const record: Record<string, unknown> = { version: INGEST_VERSION, kind: INGEST_KIND, ingestUrl: normalizedUrl, receiverAssignsOwner: v.receiverAssignsOwner };
  if (v.project !== undefined) record.project = v.project;
  if (v.consent !== undefined) record.consent = v.consent;
  if (v.ingestHeaders !== undefined && Object.keys(v.ingestHeaders).length > 0) record.ingestHeaders = v.ingestHeaders;
  if (v.flushIntervalSeconds !== undefined) record.flushIntervalSeconds = v.flushIntervalSeconds;
  if (v.project !== undefined && v.consent === 'no') {
    await bumpIngestConsentGeneration(normalizedUrl, v.project);
  }
  await replaceRecord((path, current) => {
    const savedAt =
      current.kind === 'ingest' && sameIngestConsentScope(current.value, normalized)
        ? current.value.savedAt
        : current.kind === 'ingest'
          ? Math.max(Date.now(), current.value.savedAt + 1)
          : Date.now();
    return atomicReplace(path, JSON.stringify({ ...record, savedAt }, null, 2));
  });
}

const INGEST_REVOCATIONS_VERSION = 1;

/** File recording per-(ingestUrl, project) revocation generations so consent identity survives disconnect/switches and changes only on a real "no". */
export function ingestConsentRevocationsPath(): string {
  return getCodemiePath('ingest-consent-revocations.json');
}

function ingestConsentKey(ingestUrl: string, project: string): string {
  return `${apiIdentity(normalizeIngestUrl(ingestUrl))}|${project.trim().toLowerCase()}`;
}

async function loadIngestConsentGenerations(): Promise<Record<string, number> | 'unreadable'> {
  let raw: string;
  try {
    raw = await readFile(ingestConsentRevocationsPath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : 'unreadable';
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; generations?: unknown };
    if (
      parsed.version !== INGEST_REVOCATIONS_VERSION ||
      !parsed.generations ||
      typeof parsed.generations !== 'object' ||
      Array.isArray(parsed.generations)
    ) {
      return 'unreadable';
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.generations as Record<string, unknown>)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return 'unreadable';
      out[k] = v;
    }
    return out;
  } catch {
    return 'unreadable';
  }
}

/**
 * Current consent revocation generation for `(ingestUrl, project)`: `0` before any explicit `--consent no`, incremented
 * on each revocation, or `'unreadable'` when the store cannot be read or parsed.
 */
export async function readIngestConsentGeneration(ingestUrl: string, project: string): Promise<number | 'unreadable'> {
  const generations = await loadIngestConsentGenerations();
  if (generations === 'unreadable') return 'unreadable';
  return generations[ingestConsentKey(ingestUrl, project)] ?? 0;
}

async function bumpIngestConsentGeneration(ingestUrl: string, project: string): Promise<void> {
  const path = ingestConsentRevocationsPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquirePidLock(`${path}.lock`, { mode: 'wait', budgetMs: 10_000 });
  if (!lock) throw new ConfigurationError('The ingest consent revocation store is busy and was not changed. Retry in a moment.');
  try {
    const generations = await loadIngestConsentGenerations();
    if (generations === 'unreadable') {
      throw new ConfigurationError(`The ingest consent revocation store is unreadable and was not changed: ${path}. Fix or delete it, then retry.`);
    }
    const key = ingestConsentKey(ingestUrl, project);
    const next = { ...generations, [key]: (generations[key] ?? 0) + 1 };
    await atomicReplace(path, JSON.stringify({ version: INGEST_REVOCATIONS_VERSION, generations: next }, null, 2));
  } finally {
    await lock.release();
  }
}

/** Same destination: project (trimmed, case-insensitive), canonical API identity of the environment, owner hash. */
export function sameDestination(a: StoredDestination, b: Omit<StoredDestination, 'savedAt'>): boolean {
  try {
    return (
      a.project.trim().toLowerCase() === b.project.trim().toLowerCase() &&
      apiIdentity(a.environmentUrl) === apiIdentity(b.environmentUrl) &&
      ownerHash(a.owner) === ownerHash(b.owner)
    );
  } catch {
    return false;
  }
}
