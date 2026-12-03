import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { listAnswers } from '@/agents/core/evidence/project-consent.js';
import { readRecord, recordKey, type EvidenceFields } from '@/agents/core/evidence/record-store.js';
import { stopReason, writeStop } from '@/agents/core/evidence/stop-marker.js';
import { entryFirstAt, fpDirName, pendingOwnerDir, type PendingOwnerEntry } from '@/agents/core/evidence/owner-pending.js';
import type { EvidenceIdentity } from './hold-release.js';
import { withSessionLock } from './session-lock.js';
import { readStatus } from './session-status.js';
import { destinationRecordFile, listSessionIds, withSpoolSegment } from './spool-paths.js';
import { deleteSession } from './sweep.js';
import { readVerdictState } from './verdict-store.js';

/*
 * A stored consent "no" (`evidence/project-consent.ts`) stops and deletes the held governed background sessions of
 * that project, environment and owner: the daemon on its tick, the CLI under the daemon lock when no daemon runs.
 * The unit removed is a session (by its evidence record, under the session lock), never a destination segment. The
 * stop marker outlives the deleted spool files, so a later write is deleted again while the "no" stands and a later
 * yes never restarts the session. Anything uncertain (unreadable answers, an unclassified session, a session whose
 * destination record cannot be ruled out) is left as it is: nothing is deleted on doubt.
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
 * is Personal. A session not classified yet is not known to need consent and is left for a later pass.
 */
async function isGoverned(
  key: string,
  fields: Pick<EvidenceFields, 'funding_route' | 'agent' | 'consent_ref'>,
  holdReason?: string
): Promise<boolean> {
  if (fields.funding_route === undefined || fields.agent !== undefined) return false;
  if (fields.consent_ref || holdReason === 'work_consent_required') return true;
  if ((await stopReason(key)) === 'consent_revoked') return true;
  const verdict = await readVerdictState(key);
  return verdict.state === 'ok' && verdict.verdict.class === 'personal';
}

/** Stops and deletes the refused governed sessions of the current spool scope (the root, or the segment). */
async function refuseListed(identity: EvidenceIdentity, refused: Set<string>, inSegment: boolean, affected: Set<string>): Promise<void> {
  for (const sessionId of await listSessionIds()) {
    try {
      if (inSegment && (await hasDestinationRecord(sessionId))) continue;
      const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
      const found = await readRecord(key);
      if (found?.kind !== 'existing' && found?.kind !== 'created') continue;
      const { record } = found;
      if (!record.project || !refused.has(projectKey(record.project))) continue;
      if (!(await isGoverned(key, record, (await readStatus(sessionId))?.holds?.session?.reason))) continue;
      await withSessionLock(sessionId, async () => {
        await writeStop(key, 'consent_revoked', sessionId); // first: a stop that cannot be recorded deletes nothing
        await deleteSession(sessionId);
      });
      affected.add(sessionId);
    } catch (err) {
      logger.debug('[consent-refusal] session skipped', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' }));
    }
  }
}

/** Stops and drops the refused governed batches held in owner-pending for the daemon's segment. */
async function refusePending(identity: EvidenceIdentity, refused: Set<string>, segment: string, affected: Set<string>): Promise<void> {
  const dir = join(pendingOwnerDir(), fpDirName(segment));
  for (const file of (await readdir(dir).catch(() => [] as string[])).filter((f) => entryFirstAt(f) !== undefined)) {
    const path = join(dir, file);
    try {
      const entry = JSON.parse(await readFile(path, 'utf-8')) as Partial<PendingOwnerEntry>;
      const sessionId = entry.session_id;
      const fields = entry.fields;
      if (entry.fp !== segment || entry.api_identity !== identity.api_identity || typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) continue;
      if (!fields || typeof fields !== 'object' || typeof fields.project !== 'string' || !refused.has(projectKey(fields.project))) continue;
      if (await hasDestinationRecord(sessionId)) continue; // a session proxy's batch
      const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
      if (!(await isGoverned(key, fields))) continue;
      await withSessionLock(sessionId, async () => {
        await writeStop(key, 'consent_revoked', sessionId);
        await unlink(path);
      });
      affected.add(sessionId);
    } catch (err) {
      logger.debug('[consent-refusal] held batch skipped', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
    }
  }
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
    await refuseListed(identity, refused, false, affected);
    if (options.segment) {
      const segment = options.segment;
      await withSpoolSegment(segment, () => refuseListed(identity, refused, true, affected));
      await refusePending(identity, refused, segment, affected);
    }
    if (affected.size > 0) logger.info(`[consent-refusal] ${affected.size} session(s) stopped and deleted after a consent refusal`);
    return affected.size;
  } catch (err) {
    logger.debug('[consent-refusal] pass failed', ...sanitizeLogArgs({ err: err instanceof Error ? err.name : 'error' }));
    return 0;
  }
}
