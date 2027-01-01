import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { listAnswers } from '@/agents/core/evidence/project-consent.js';
import { readRecord, recordKey, type EvidenceFields } from '@/agents/core/evidence/record-store.js';
import { stopReason, writeStop } from '@/agents/core/evidence/stop-marker.js';
import { revocationStops } from '@/agents/core/evidence/session-scope.js';
import { entryFirstAt, fpDirName, pendingOwnerDir, type PendingOwnerEntry } from '@/agents/core/evidence/owner-pending.js';
import { acquireForwardLock } from './forward-lock.js';
import type { EvidenceIdentity } from './hold-release.js';
import { withSessionLock } from './session-lock.js';
import { readStatusState } from './session-status.js';
import { destinationRecordFile, listSessionIds, listSessionIdsStrict, withSpoolSegment } from './spool-paths.js';
import { sessionCollection } from './session-destination.js';
import { deleteSession } from './sweep.js';
import { readVerdictState } from './verdict-store.js';

/*
 * A stored consent "no" (`evidence/project-consent.ts`) stops and deletes the held governed background sessions of
 * that project, environment and owner. The command that stores the "no" applies it before it returns
 * (`refuseProject`); the daemon's pass repeats it on each tick while the "no" stands (`applyRefusals`). The unit
 * removed is a session (by its evidence record), never a destination segment. The stop marker outlives the deleted
 * spool files, so a later write is deleted again while the "no" stands and a later yes never restarts the session.
 * Anything uncertain (unreadable answers, an unclassified session, a session whose destination record cannot be ruled
 * out, a session or held batch that cannot be read) is left as it is: nothing is deleted on doubt. The daemon's pass
 * skips what it cannot read and meets it again on its next tick; the command's walk reports it, since a later yes
 * could still release it.
 */

export interface RefusalOptions {
  /**
   * The daemon's own destination segment (its environment and owner): its sessions without a destination record and
   * its owner-pending batches are background ones. Session-proxy sessions there carry a destination record and are kept.
   */
  segment?: string;
}

const projectKey = (p: string): string => p.trim().toLowerCase();

/** Projects with a stored "no" for this owner and environment; empty when the answers file cannot be read. */
async function refusedProjects(identity: EvidenceIdentity): Promise<Set<string>> {
  const answers = await listAnswers(identity);
  if (answers === 'unreadable') return new Set();
  return new Set(answers.filter((a) => a.answer === 'no').map((a) => projectKey(a.project)));
}

/** A session-proxy session records its destination at the spool root; an unreadable one cannot be ruled out. */
async function hasDestinationRecord(sessionId: string): Promise<boolean> {
  try {
    await stat(destinationRecordFile(sessionId));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * A Claude Code session that needs consent (personal, or unknown with a subscription): recorded on the new contract
 * and known to rely on consent — it froze one, it is held for one, a refusal already stopped it, or its sticky verdict
 * is Personal. A session not classified yet is not known to need consent and is left for a later pass. Throws when the
 * verdict that would decide it cannot be read: it may hide a Personal one.
 */
async function isGoverned(
  key: string,
  fields: Pick<EvidenceFields, 'funding_route' | 'agent' | 'consent_ref'>,
  holdReason?: string
): Promise<boolean> {
  if (fields.funding_route === undefined || fields.agent !== undefined) return false;
  // An API-key session's consent does not make it governed: only a Personal classification or a consent hold does.
  if ((fields.consent_ref && revocationStops(fields)) || holdReason === 'work_consent_required') return true;
  if ((await stopReason(key)) === 'consent_revoked') return true;
  const verdict = await readVerdictState(key);
  if (verdict.state === 'unreadable') throw new Error('The verdict cannot be read');
  return verdict.state === 'ok' && verdict.verdict.class === 'personal';
}

/** One walk over the held governed sessions of the refused projects: how it lists, and what it does with each. */
interface RefusalWalk {
  refused: Set<string>;
  /** The session ids of the current spool scope. */
  listSessions(): Promise<string[]>;
  /** The file names of an owner-pending directory. */
  listPending(dir: string): Promise<string[]>;
  /** Stops one selected session and deletes its data: the held batch at `pendingPath`, else its spool files. */
  refuse(key: string, sessionId: string, pendingPath?: string): Promise<void>;
  /** Told of each session (by its id) or held batch (no id) that could not be read, and so was left as it is. */
  unread?(sessionId?: string): void;
}

/**
 * Refuses the governed sessions of the refused projects in the current spool scope (the root, or the segment). A
 * session whose record, hold or verdict cannot be read is left as it is and reported to `walk.unread`.
 */
async function refuseListed(identity: EvidenceIdentity, walk: RefusalWalk, inSegment: boolean): Promise<void> {
  for (const sessionId of await walk.listSessions()) {
    try {
      if (inSegment && (await hasDestinationRecord(sessionId))) continue;
      const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
      const found = await readRecord(key);
      if (!found) continue; // no record under this owner and environment: not a session of theirs
      if (found.kind !== 'existing' && found.kind !== 'created') throw new Error(`The evidence record cannot be read: ${found.kind}`);
      const { record } = found;
      if (!record.project || !walk.refused.has(projectKey(record.project))) continue;
      const status = await readStatusState(sessionId);
      if (!(await isGoverned(key, record, status.kind === 'ok' ? status.status.holds?.session?.reason : undefined))) {
        if (status.kind === 'unreadable') throw new Error('The session status cannot be read'); // its hold may be the consent one
        continue;
      }
      await walk.refuse(key, sessionId);
    } catch (err) {
      logger.debug('[consent-refusal] session skipped', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' }));
      walk.unread?.(sessionId);
    }
  }
}

/**
 * Refuses the governed batches of the refused projects held in owner-pending for the daemon's segment. A batch that
 * cannot be read is left as it is and reported to `walk.unread`.
 */
async function refusePending(identity: EvidenceIdentity, walk: RefusalWalk, segment: string): Promise<void> {
  const dir = join(pendingOwnerDir(), fpDirName(segment));
  for (const file of (await walk.listPending(dir)).filter((fileName) => entryFirstAt(fileName) !== undefined)) {
    const path = join(dir, file);
    try {
      const entry = JSON.parse(await readFile(path, 'utf-8')) as Partial<PendingOwnerEntry>;
      const sessionId = entry.session_id;
      const fields = entry.fields;
      if (entry.fp !== segment || entry.api_identity !== identity.api_identity || typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) continue;
      if (!fields || typeof fields !== 'object' || typeof fields.project !== 'string' || !walk.refused.has(projectKey(fields.project))) continue;
      if (await hasDestinationRecord(sessionId)) continue; // a session proxy's batch
      const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
      if (!(await isGoverned(key, fields))) continue;
      await walk.refuse(key, sessionId, path);
    } catch (err) {
      if (isMissing(err)) continue; // the daemon's replay consumed the batch after the listing
      logger.debug('[consent-refusal] held batch skipped', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
      walk.unread?.();
    }
  }
}

/** The spool root, then `segment` (its sessions without a destination record) and its owner-pending batches. */
async function walkRefusals(identity: EvidenceIdentity, walk: RefusalWalk, segment: string | undefined): Promise<void> {
  await refuseListed(identity, walk, false);
  if (!segment) return;
  await withSpoolSegment(segment, () => refuseListed(identity, walk, true));
  await refusePending(identity, walk, segment);
}

/**
 * Applies the stored "no" answers of `identity` (the daemon's owner and environment): each held governed background
 * session of a refused project — at the spool root, in `options.segment` without a destination record, or held in
 * owner-pending for that segment — gets the stop `consent_revoked` and its data is deleted. Returns how many sessions
 * were stopped and deleted. Without a "no" for this identity (or with an unreadable answers file) nothing is walked.
 * Never throws.
 */
export async function applyRefusals(identity: EvidenceIdentity, options: RefusalOptions = {}): Promise<number> {
  try {
    const refused = await refusedProjects(identity);
    if (refused.size === 0) return 0;
    const affected = new Set<string>();
    await walkRefusals(identity, {
      refused,
      listSessions: listSessionIds,
      listPending: (dir) => readdir(dir).catch(() => [] as string[]),
      refuse: async (key, sessionId, pendingPath) => {
        await withSessionLock(sessionId, async () => {
          await writeStop(key, 'consent_revoked', sessionId); // first: a stop that cannot be recorded deletes nothing
          await (pendingPath ? unlink(pendingPath) : deleteSession(sessionId));
        });
        affected.add(sessionId);
      },
    }, options.segment);
    if (affected.size > 0) logger.info(`[consent-refusal] ${affected.size} session(s) stopped and deleted after a consent refusal`);
    return affected.size;
  } catch (err) {
    logger.debug('[consent-refusal] pass failed', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
    return 0;
  }
}

/**
 * Applies a stored consent `"no"` from a credential-less ingest destination record (`background-destination.json`)
 * against the ingest spool segment alone: selects sessions belonging to the `ingest` collection whose evidence record
 * matches `project` under `identity`, writes the `consent_revoked` stop marker first, and deletes their spool files.
 * Never touches the spool root or login sessions. Never throws.
 */
export async function applyIngestSegmentRefusals(
  identity: EvidenceIdentity,
  project: string,
  segment: string
): Promise<number> {
  const target = projectKey(project);
  if (!target) return 0;
  try {
    const affected = new Set<string>();
    await withSpoolSegment(segment, async () => {
      for (const sessionId of await listSessionIds()) {
        try {
          if ((await sessionCollection(sessionId)) !== 'ingest') continue;
          const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
          const found = await readRecord(key);
          if (!found) continue;
          if (found.kind !== 'existing' && found.kind !== 'created') continue;
          const { record } = found;
          if (!record.project || projectKey(record.project) !== target) continue;
          const status = await readStatusState(sessionId);
          if (!(await isGoverned(key, record, status.kind === 'ok' ? status.status.holds?.session?.reason : undefined))) {
            continue;
          }
          await withSessionLock(sessionId, async () => {
            await writeStop(key, 'consent_revoked', sessionId);
            await deleteSession(sessionId);
          });
          affected.add(sessionId);
        } catch (err) {
          logger.debug('[consent-refusal] ingest session skipped', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' }));
        }
      }
    });
    if (affected.size > 0) logger.info(`[consent-refusal] ${affected.size} ingest session(s) stopped and deleted after a consent refusal`);
    return affected.size;
  } catch (err) {
    logger.debug('[consent-refusal] ingest pass failed', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
    return 0;
  }
}

/** `deleted`: stopped, its held data gone; `files_left`: stopped, its data still there; `not_stopped`: nothing changed. */
export type RefusalOutcome = 'deleted' | 'files_left' | 'not_stopped';

/** What `refuseProject` did to one held session. */
export interface RefusalResult {
  sessionId: string;
  outcome: RefusalOutcome;
}

/** The options of `refuseProject`: the segment to walk after the spool root, and how long to wait for busy sessions. */
export interface ProjectRefusalOptions extends RefusalOptions {
  /** How long the whole walk waits for forward locks a proxy pass holds (default `REFUSAL_LOCK_WAIT_MS`). */
  lockWaitMs?: number;
}

/** The default wait of one `refuseProject` walk for the forward locks a proxy pass holds, in milliseconds. */
export const REFUSAL_LOCK_WAIT_MS = 5_000;

/** Worst first: a session met twice (at the root and in owner-pending) keeps the earlier of its outcomes here. */
const OUTCOME_ORDER: readonly RefusalOutcome[] = ['not_stopped', 'files_left', 'deleted'];

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Stops one session, then deletes its data. The stop waits for no forward lock and no daemon lock, so a proxy pass
 * that holds the session cannot keep it releasable; the spool files go only under the forward lock, which excludes
 * that pass and a release. `deleted` only when every file of the session is gone. Never throws.
 */
async function stopThenDelete(key: string, sessionId: string, pendingPath: string | undefined, lockWaitMs: number, deadlineMs: number): Promise<RefusalOutcome> {
  try {
    await writeStop(key, 'consent_revoked', sessionId);
  } catch (err) {
    logger.debug('[consent-refusal] stop not recorded', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' }));
    return 'not_stopped'; // a stop that cannot be recorded deletes nothing
  }
  try {
    if (pendingPath) {
      await unlink(pendingPath).catch((err: unknown) => {
        if (!isMissing(err)) throw err;
      });
      return 'deleted';
    }
    const lock = await acquireForwardLock(sessionId, { mode: 'wait', budgetMs: lockWaitMs, deadlineMs });
    if (!lock) return 'files_left';
    try {
      return (await withSessionLock(sessionId, () => deleteSession(sessionId))) ? 'deleted' : 'files_left';
    } finally {
      await lock.release();
    }
  } catch (err) {
    logger.debug('[consent-refusal] held data not deleted', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' }));
    return 'files_left';
  }
}

/**
 * Applies a "no" for `project` at once, for the command that stores it: each held governed background session of the
 * project under `identity` — selected as `applyRefusals` selects — gets the stop `consent_revoked`, then its data is
 * deleted. The project is given, never read back from the answers file, which another command may have changed since.
 * One result per session, its worst outcome; a session that could not be read is `not_stopped`. `undefined`: a listing
 * failed or a held batch could not be read, the walk did not run to its end. Never throws.
 */
export async function refuseProject(identity: EvidenceIdentity, project: string, options: ProjectRefusalOptions = {}): Promise<RefusalResult[] | undefined> {
  const lockWaitMs = options.lockWaitMs ?? REFUSAL_LOCK_WAIT_MS;
  const deadlineMs = Date.now() + lockWaitMs; // one deadline for the walk: a wait per session multiplies by the busy sessions
  const outcomes = new Map<string, RefusalOutcome>();
  let complete = true;
  try {
    await walkRefusals(identity, {
      refused: new Set([projectKey(project)]),
      listSessions: listSessionIdsStrict,
      listPending: (dir) => readdir(dir).catch((err: unknown) => {
        if (isMissing(err)) return [] as string[];
        throw err;
      }),
      refuse: async (key, sessionId, pendingPath) => {
        const outcome = await stopThenDelete(key, sessionId, pendingPath, lockWaitMs, deadlineMs);
        const prior = outcomes.get(sessionId);
        if (!prior || OUTCOME_ORDER.indexOf(outcome) < OUTCOME_ORDER.indexOf(prior)) outcomes.set(sessionId, outcome);
      },
      unread: (sessionId) => {
        if (sessionId) outcomes.set(sessionId, 'not_stopped');
        else complete = false;
      },
    }, options.segment);
    if (!complete) return undefined;
    return [...outcomes].map(([sessionId, outcome]) => ({ sessionId, outcome }));
  } catch (err) {
    logger.debug('[consent-refusal] walk failed', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
    return undefined;
  }
}
