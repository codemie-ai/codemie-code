import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { atomicReplace } from '@/agents/core/evidence/record-store.js';

/*
 * The stored destination: the one background destination the user chose with `codemie proxy connect`, kept user-local
 * (never in a repo or profile). Holds no credentials, intake URL, key or daemon-start values. Written only by proxy
 * connect. An unreadable or unknown-version file, or one with a blank field, is `unreadable`: readers never fall back,
 * the writer never overwrites.
 */

const STORE_VERSION = 1;

export interface StoredDestination {
  project: string;
  environmentUrl: string;
  owner: string;
  /** The login-store address (the profile's `codeMieUrl`, else `baseUrl`). */
  loginUrl: string;
  savedAt: number;
}

export type StoredDestinationRead = { kind: 'stored'; value: StoredDestination } | { kind: 'none' } | { kind: 'unreadable' };

const STRING_KEYS = ['project', 'environmentUrl', 'owner', 'loginUrl'] as const;

/** The stored destination's file, for messages that name it. */
export function storedDestinationPath(): string {
  return getCodemiePath('background-destination.json');
}

/** Every record field connect sets is a non-blank string: a blank one names no destination. */
const nonBlank = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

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

/**
 * Reads the stored destination: `stored` with its value, `none` when no file exists, `unreadable` for a file that cannot
 * be read or parsed or has another version (callers never fall back to another source then). Never throws.
 */
export async function readStoredDestination(): Promise<StoredDestinationRead> {
  let raw: string;
  try {
    raw = await readFile(storedDestinationPath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!validRecord(parsed)) return { kind: 'unreadable' };
    const { project, environmentUrl, owner, loginUrl, savedAt } = parsed;
    return { kind: 'stored', value: { project, environmentUrl, owner, loginUrl, savedAt } };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** Replaces the stored destination. Refuses to overwrite an unreadable or unknown-version file. Only caller: proxy connect. */
export async function writeStoredDestination(value: Omit<StoredDestination, 'savedAt'>): Promise<void> {
  const blank = STRING_KEYS.filter((k) => !nonBlank(value[k]));
  if (blank.length > 0) {
    throw new ConfigurationError(`The background destination was not saved: ${blank.join(', ')} is empty.`);
  }
  const path = storedDestinationPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquirePidLock(`${path}.lock`, { mode: 'wait', budgetMs: 10_000 });
  if (!lock) throw new ConfigurationError('The background destination store is busy and was not changed. Retry in a moment.');
  try {
    if ((await readStoredDestination()).kind === 'unreadable') {
      throw new ConfigurationError(`The background destination record is unreadable and was not changed: ${path}. Fix or delete it, then retry.`);
    }
    const { project, environmentUrl, owner, loginUrl } = value;
    await atomicReplace(path, JSON.stringify({ version: STORE_VERSION, project, environmentUrl, owner, loginUrl, savedAt: Date.now() }, null, 2));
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
