import { mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { readPinBinding } from '@/agents/core/session-project-pin.js';
import { readStoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { NO_DESTINATION_HOLD, spoolSegment } from '@/cli/commands/shared/analytics-collection/spool-segment.js';
import { apiIdentity, ownerHash } from './api-identity.js';
import { evidenceDir, publish, readRecord, rebindFileName, recordKey, type EvidenceRecord } from './record-store.js';

/*
 * EPMCDME-18473: a background session whose stored destination moved (`proxy connect --profile` to another environment or
 * login) goes on under the new destination's record. The rebind sidecar of the new record names the destination its
 * earlier lines were bound to, until a hook batch carrying it was answered 2xx.
 */

const RECORD_RE = /^[0-9a-f]{64}\.json$/;

/** The destination a moved session's earlier lines were bound to (its spool segment) and that record's fields. */
export interface RebindMarker {
  from: string;
  fields: Record<string, unknown>;
}

/** Records the rebind once (a concurrent hook's marker wins). False, never a throw, when it could not be written. */
export async function markRebind(key: string, marker: RebindMarker): Promise<boolean> {
  try {
    await mkdir(evidenceDir(), { recursive: true, mode: 0o700 });
    await publish(join(evidenceDir(), rebindFileName(key)), JSON.stringify(marker), { strict: true });
    return true;
  } catch (err) {
    logger.debug(`[evidence-rebind] marker not written: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    return false;
  }
}

/** The pending rebind of the record under `key`, until a batch carrying it was answered 2xx. Never throws. */
export async function readRebind(key: string): Promise<RebindMarker | undefined> {
  try {
    const m = JSON.parse(await readFile(join(evidenceDir(), rebindFileName(key)), 'utf-8')) as Partial<RebindMarker>;
    return typeof m.from === 'string' && m.fields && typeof m.fields === 'object' ? { from: m.from, fields: m.fields } : undefined;
  } catch {
    return undefined;
  }
}

/** The rebind was delivered: later batches no longer carry it. Never throws. */
export async function clearRebind(key: string): Promise<void> {
  await unlink(join(evidenceDir(), rebindFileName(key))).catch(() => undefined);
}

/**
 * The most recent validated record of `sessionId` under a key other than `exceptKey` (latest created, then last used): the
 * record the session got under the destination the stored destination last moved away from. After two moves the older
 * destination's record is never picked. Undefined when none validates. Never throws.
 */
export async function otherDestinationRecord(sessionId: string, exceptKey: string): Promise<EvidenceRecord | undefined> {
  let names: string[];
  try {
    names = (await readdir(evidenceDir())).filter((n) => RECORD_RE.test(n));
  } catch {
    return undefined;
  }
  let latest: EvidenceRecord | undefined;
  for (const name of names) {
    const key = name.slice(0, -'.json'.length);
    if (key === exceptKey) continue;
    const found = await readRecord(key).catch(() => undefined);
    if (found?.kind !== 'existing' || found.record.session_id !== sessionId) continue;
    const r = found.record;
    if (!latest || r.created > latest.created || (r.created === latest.created && r.last_used > latest.last_used)) latest = r;
  }
  return latest;
}

/** The record key the stored destination's environment and login give `sessionId`; undefined when it names no valid URL. */
function storedDestinationKey(environmentUrl: string, owner: string, sessionId: string): string | undefined {
  try {
    return recordKey(apiIdentity(environmentUrl), ownerHash(owner), sessionId);
  } catch {
    return undefined;
  }
}

/** A session open across a move of the stored destination: the previous destination's record and its spool segment. */
export interface MovedDestination {
  old: EvidenceRecord;
  from: string;
}

/**
 * Whether the session's record under `key` is missing because the stored destination moved: a destination is stored, it is
 * the one `key` was computed for (the current login), and another destination's record exists. An account change under an
 * unchanged stored destination is no move. `from` is the destination the session's pin was taken under; when the pin
 * already names the stored destination (or none), no previous destination is known and nothing is held for one. Read
 * before the stamp re-pins the session. Never throws.
 */
export async function movedDestinationSource(sessionId: string, key: string): Promise<MovedDestination | undefined> {
  const stored = await readStoredDestination();
  if (stored.kind !== 'stored') return undefined;
  if (storedDestinationKey(stored.value.environmentUrl, stored.value.owner, sessionId) !== key) return undefined;
  const old = await otherDestinationRecord(sessionId, key);
  if (!old) return undefined;
  const pinned = await readPinBinding(sessionId).catch(() => undefined);
  const from = pinned && pinned !== spoolSegment(stored.value) ? pinned : NO_DESTINATION_HOLD;
  return { old, from };
}
