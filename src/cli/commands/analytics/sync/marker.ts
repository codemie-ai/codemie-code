/**
 * "Last sent" marker for `codemie analytics sync` — collector-compatible.
 *
 * `readMarker`/`writeMarker` take an optional `path`, defaulting to
 * `getCodemiePath('analytics-last-sent')` — the webhook target's marker, kept at that exact
 * path for collector compatibility. The git target has its own, separate marker file
 * (`targets/git-target.ts#gitMarkerPath`, `analytics-last-sent-git`); `run-sync.ts` picks
 * the path per target so each target's "last sent" is tracked independently. Mode `0o600`,
 * re-chmod'd after every write, since the marker records when data last left the machine.
 * Content is an ISO timestamp, matching the standalone collector's marker so a
 * collector-written marker is honoured by the first CLI run.
 *
 * `readMarker` falls back to the file's mtime — same as the collector — when the content is
 * empty or not a valid timestamp, and returns `null` (treated as absent) when the resolved
 * timestamp lies in the future relative to the injected `now`, or when the file does not
 * exist.
 *
 * The email marker (`analytics-sync-email`, mode `0o600`) is one per machine, not per target: the sync email the last
 * delivery went out under.
 */

import { chmod, mkdir, readFile, stat, writeFile } from 'fs/promises';
import { dirname } from 'path';

import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

import { errorMessage } from './redact.js';

const MARKER_FILE_MODE = 0o600;

function defaultMarkerPath(): string {
  return getCodemiePath('analytics-last-sent');
}

/**
 * Read the "last sent" marker.
 *
 * Missing file -> `null`. Empty or unparseable content -> the file's mtime (collector
 * behaviour). A resolved timestamp later than `now` -> `null` (treated as absent).
 */
export async function readMarker(now: Date, path: string = defaultMarkerPath()): Promise<Date | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const trimmed = raw.trim();
  let resolved: Date;
  if (trimmed === '') {
    resolved = (await stat(path)).mtime;
  } else {
    const parsed = new Date(trimmed);
    resolved = Number.isNaN(parsed.getTime()) ? (await stat(path)).mtime : parsed;
  }

  if (resolved.getTime() > now.getTime()) {
    return null;
  }

  return resolved;
}

/**
 * Write the "last sent" marker as an ISO timestamp, mode `0o600`.
 */
export async function writeMarker(at: Date, path: string = defaultMarkerPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, at.toISOString(), { mode: MARKER_FILE_MODE });
  await chmod(path, MARKER_FILE_MODE);
}

/** The sync email of the last delivery. */
export interface SyncEmailMarker {
  email: string;
}

/** The email marker's path, `~/.codemie/analytics-sync-email`. */
export function syncEmailMarkerPath(): string {
  return getCodemiePath('analytics-sync-email');
}

/** An email as two sync runs compare it: trimmed and lowercased. */
export function sameSyncEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The sentence of a sync email change, the same in the run log and in `sync status`. */
export function syncEmailChangeSentence(previous: string, current: string): string {
  return `sync email changed from ${previous} to ${current}: the sessions of the lookback go out under ${current} too`;
}

/**
 * Read the email marker. A missing file, a blank or malformed content, or a file that cannot be read -> `null` (no
 * email delivered yet).
 */
export async function readSyncEmailMarker(path: string = syncEmailMarkerPath()): Promise<SyncEmailMarker | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[analytics-sync] the sync email marker was not read', ...sanitizeLogArgs({ path, err: errorMessage(err) }));
    }
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const email = (parsed as { email?: unknown } | null)?.email;
  return typeof email === 'string' && email.trim() !== '' ? { email } : null;
}

/** Write the email marker, mode `0o600`. */
export async function writeSyncEmailMarker(marker: SyncEmailMarker, path: string = syncEmailMarkerPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ email: marker.email }), { mode: MARKER_FILE_MODE });
  await chmod(path, MARKER_FILE_MODE);
}
