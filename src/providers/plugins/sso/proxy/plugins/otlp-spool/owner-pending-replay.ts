import { readFile, readdir, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { createOrRead, recordKey } from '@/agents/core/evidence/record-store.js';
import { scopeViolation } from '@/agents/core/evidence/session-scope.js';
import { writeStop } from '@/agents/core/evidence/stop-marker.js';
import {
  entryFirstAt,
  fpDirName,
  pendingOwnerDir,
  type PendingOwnerEntry,
} from '@/agents/core/evidence/owner-pending.js';
import { credentialFingerprint } from '@/providers/core/credential-owner.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { heldRetentionMs } from './spool-config.js';
import { appendSpool, recordStampLoss } from './spool-io.js';
import { withSpoolSegment } from './spool-paths.js';
import { claimSessionDestination } from './session-destination.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';
import type { OtlpHookLifecycle } from '../otlp.plugin.js';
import { hookEventProjectNames, hookEventReduced } from './session-project.js';

const STALE_TMP_MS = 60 * 60_000;
const EXPIRED_REASON = 'owner_unresolved_expired';
const UNDELIVERED_EXPIRED_REASON = 'daemon_undelivered_expired';

const list = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);

/** Drops entries past the held-retention window (named loss, byte count), leftovers of finished replays and stale temp files. */
async function sweepPending(now: number): Promise<void> {
  const root = pendingOwnerDir();
  for (const dirName of await list(root)) {
    const dir = join(root, dirName);
    for (const file of await list(dir)) {
      const path = join(dir, file);
      try {
        if (file.endsWith('.done')) {
          await unlink(path); // fully appended before the rename; never replayed again
        } else if (file.endsWith('.tmp')) {
          if (now - (await stat(path)).mtimeMs > STALE_TMP_MS) await unlink(path);
        } else {
          const firstAt = entryFirstAt(file) ?? (await stat(path)).mtimeMs;
          if (now - firstAt < heldRetentionMs()) continue;
          const bytes = (await stat(path)).size;
          let sessionId = '';
          let events = 1;
          let undelivered = false;
          try {
            const entry = JSON.parse(await readFile(path, 'utf8')) as Partial<PendingOwnerEntry>;
            sessionId = typeof entry.session_id === 'string' ? entry.session_id : '';
            events = Array.isArray(entry.events) ? Math.max(1, entry.events.length) : 1;
            undelivered = entry.undelivered === true;
          } catch {
            /* unreadable: still expires, with the identity-outage reason */
          }
          await unlink(path);
          // A known-owner entry the daemon never took has no unresolved owner: it names its own loss.
          const reason = undelivered ? UNDELIVERED_EXPIRED_REASON : EXPIRED_REASON;
          logger.warn(
            undelivered
              ? '[owner-pending] held hook events dropped: the daemon did not take them within the retention window'
              : '[owner-pending] held hook events dropped: owner not resolved within the retention window',
            ...sanitizeLogArgs({ reason, bytes, events })
          );
          if (sessionId && isSafeSessionId(sessionId)) await recordStampLoss(sessionId, reason, events, now);
        }
      } catch (error) {
        logger.debug(`[owner-pending] sweep skipped an entry: ${error instanceof Error ? error.name : 'error'}`);
      }
    }
    await rmdir(dir).catch(() => undefined); // only succeeds when empty
  }
}

async function sessionOf(path: string): Promise<string | undefined> {
  try {
    const id = (JSON.parse(await readFile(path, 'utf8')) as PendingOwnerEntry).session_id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** `true` only when the entry's events are in the spool; `false` leaves it queued (and blocks the session's later entries, keeping order). */
async function replayEntry(
  path: string,
  fp: string,
  api: string,
  email: string,
  lifecycle?: Pick<OtlpHookLifecycle, 'skipAppend'>,
  /** The entry is bound to a destination segment (`fp` is the segment), not to a login: its environment is the segment's. */
  segmentBound = false,
  /** The entry was held with no destination at all: it is sent to this project, the stored destination's. */
  destinationProject?: string,
  /** The destination of the segment's sessions, recorded for the session before its events reach the segment. */
  destination?: SessionAnalyticsDestination
): Promise<boolean> {
  let entry: PendingOwnerEntry;
  try {
    entry = JSON.parse(await readFile(path, 'utf8')) as PendingOwnerEntry;
  } catch {
    return false; // unreadable: left to expire
  }
  if (
    entry.v !== 1 || entry.fp !== fp || (!segmentBound && entry.api_identity !== api) || !isSafeSessionId(entry.session_id) ||
    !Array.isArray(entry.events) || entry.events.length === 0 ||
    // The normal hook path rejects these before the spool (a blank or foreign session id would hold the session's hooks stream until retention).
    typeof entry.agentName !== 'string' || !entry.agentName ||
    !entry.events.every((event) => event !== null && typeof event === 'object' && event['session_id'] === entry.session_id)
  ) {
    return false; // not this login/environment, or malformed: never replayed, left to expire
  }

  const owner = ownerHash(email);
  const key = recordKey(api, owner, entry.session_id);
  const fields = { ...entry.fields, ...sentTo(destinationProject), api_identity: api, owner_hash: owner };
  let created = await createOrRead(key, fields);
  if (created.kind === 'evidence_capacity') {
    const { pendingSpoolSessionIds } = await import('./sweep.js');
    created = await createOrRead(key, fields, { pendingSessionIds: await pendingSpoolSessionIds() });
  }
  if (created.kind !== 'created' && created.kind !== 'existing') return false; // retried on a later tick

  // An already-recorded session was not scope-checked at hook time (no owner then). Its held content must still fit the
  // record's project, generation and consent-covered folder; otherwise the session stops and the content is dropped, never published.
  // While the consent cannot be told nothing is decided: the entry stays queued and is asked again on a later tick.
  if (created.kind === 'existing') {
    const violation = await scopeViolation(created.record, {
      cwd: entry.cwd,
      projectAtCwd: entry.project_at_cwd ?? '',
      generation: entry.fields.collection_generation ?? 0,
    });
    if (violation === 'unknown') return false;
    if (violation) {
      await writeStop(key, violation, entry.session_id);
      await unlink(path);
      logger.warn('[owner-pending] held hook events dropped: session scope changed during the identity outage', ...sanitizeLogArgs({ reason: violation, events: entry.events.length }));
      return true;
    }
  }

  // Hook-time facts stay as captured; only identity comes from the verified login (never git/OS/config values).
  // A batch held with no destination names the project its record carries (the destination's, unless a later hook of
  // the session stamped the record first): the record is the single source, events never disagree with it.
  // The project override applies to reduced events too (`codemie_project_name` is on the keep-list). An event reduced
  // at hook time keeps all its identity fields redacted, source label included, exactly as every other reduced event
  // leaves the machine; the owner travels in the entry's `owner_hash`/`api_identity`.
  const sentProject = destinationProject ? created.record.project : undefined;
  const events = entry.events.map((event) => {
    const withProject = sentProject ? { ...event, codemie_project_name: sentProject } : event;
    return hookEventReduced(event)
      ? withProject
      : { ...withProject, user_email: email, developer_name: email, identity_source: 'jwt' };
  });
  const lines = events.map((event) => JSON.stringify({ agentName: entry.agentName, hookEvent: JSON.stringify(event), evidence_v: 1 }));
  // A segment session is sent only to its recorded destination: with no record the tick holds it as
  // `analytics_endpoint_mismatch` until it is dropped. A session proxy recorded one when it held the batch; a background
  // daemon records its stored destination here (an existing record is kept), under the project the session's record
  // carries: the one its hooks were stamped with, so a project change since the hold does not move the session.
  if (segmentBound && destination) {
    await claimSessionDestination(entry.session_id, { ...destination, project: created.record.project || destination.project });
  }
  // A skipped duplicate is consumed under the spool lock after the scope check. A refused write retries.
  const covered = lifecycle?.skipAppend(entry.agentName, entry.session_id, events);
  let deduplicated = false;
  const skipIf = covered && (async (): Promise<boolean> => (deduplicated = await covered()));
  const appended = await appendSpool(entry.session_id, 'hooks', lines.join('\n') + '\n', events.flatMap((event) => hookEventProjectNames(event)), { carriedSince: entry.undelivered ? undefined : entry.first_at, skipIf, reduced: events.some((event) => hookEventReduced(event)) });
  if (!appended && !deduplicated) return false; // not the head of the pending range, or too many ranges: stays queued with its original age
  await rename(path, path.replace(/\.json$/, '.done'));
  await unlink(path.replace(/\.json$/, '.done')).catch(() => undefined);
  return true;
}

/**
 * The record fields of a batch held with no destination, once one exists: the destination's project, as a `proxy`-origin
 * project (its consent is the project's answer), without the launcher binding computed for the folder's project.
 */
function sentTo(destinationProject: string | undefined): Partial<PendingOwnerEntry['fields']> {
  return destinationProject
    ? { project: destinationProject, project_source: 'profile', po: 'p', projectBinding: undefined }
    : {};
}

/** Replays the entries of one queue directory in order; a deferred entry blocks the later entries of its session. */
async function replayDir(
  fp: string,
  api: string,
  email: string,
  lifecycle: Pick<OtlpHookLifecycle, 'skipAppend'> | undefined,
  segmentBound: boolean,
  destinationProject?: string,
  destination?: SessionAnalyticsDestination
): Promise<void> {
  const dir = join(pendingOwnerDir(), fpDirName(fp));
  const blocked = new Set<string>(); // a deferred entry blocks later entries of its session (order)
  for (const file of (await list(dir)).filter((f) => f.endsWith('.json')).sort()) {
    try {
      const sid = await sessionOf(join(dir, file));
      if (sid && blocked.has(sid)) continue;
      if (!(await replayEntry(join(dir, file), fp, api, email, lifecycle, segmentBound, destinationProject, destination)) && sid) blocked.add(sid);
    } catch (error) {
      const sid = await sessionOf(join(dir, file));
      if (sid) blocked.add(sid);
      logger.debug(`[owner-pending] replay deferred: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
}

/**
 * Proxy tick step: expire, then replay what belongs to the current login once it carries a verified owner: the entries
 * bound to this exact login, and — for a proxy that walks a destination segment (`segment`, its own: the environment
 * and owner of this login) — the entries a session proxy held for that destination's owner, stamped and spooled inside
 * that segment. A background daemon that owns the stored destination also takes the batches hooks held with no
 * destination at all (`unbound`: their binding and the stored destination's project): they are stamped with this login's
 * environment and that project and spooled in the segment, where the tick applies the project's consent answer as to
 * any other session. Entries of any other login, environment or segment are untouched. Every session spooled in the
 * segment gets `destination` recorded (`segmentDestination`), so the tick sends it there. Never throws.
 */
export async function processPendingOwner(
  auth: SSOAuth | undefined,
  now: number = Date.now(),
  lifecycle?: Pick<OtlpHookLifecycle, 'skipAppend'>,
  segment?: string,
  unbound?: { fp: string; project: string },
  destination?: SessionAnalyticsDestination
): Promise<void> {
  try {
    await sweepPending(now);
    if (!auth) return;
    const email = resolveEmailFromCredentials(auth);
    if (!email) return;
    const api = apiIdentity(auth.apiUrl);
    await replayDir(credentialFingerprint(auth), api, email, lifecycle, false);
    if (segment) await withSpoolSegment(segment, () => replayDir(segment, api, email, lifecycle, true, undefined, destination));
    if (segment && unbound) {
      // A batch held with no destination is sent to the stored destination's project: so is its session's record.
      const sentTo = destination && { ...destination, project: unbound.project };
      await withSpoolSegment(segment, () => replayDir(unbound.fp, api, email, lifecycle, true, unbound.project, sentTo));
    }
  } catch (error) {
    logger.debug(`[owner-pending] pass failed: ${error instanceof Error ? error.name : 'error'}`);
  }
}

/** Whether any hook batch of the session is still held for an owner (not yet replayed into the spool). Never throws. */
export async function hasHeldOwnerBatch(sessionId: string): Promise<boolean> {
  try {
    const root = pendingOwnerDir();
    for (const dirName of await list(root)) {
      const dir = join(root, dirName);
      for (const file of (await list(dir)).filter((f) => f.endsWith('.json'))) {
        if ((await sessionOf(join(dir, file))) === sessionId) return true;
      }
    }
  } catch (error) {
    logger.debug(`[owner-pending] held batch lookup failed: ${error instanceof Error ? error.name : 'error'}`);
  }
  return false;
}
