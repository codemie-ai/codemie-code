/**
 * The destination a session is spooled with: recorded once, by the first session proxy that spools the session, and
 * kept for every later post of the same session id (a resumed session stays in its first destination's segment).
 */
import { mkdir, readFile } from 'node:fs/promises';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { publish } from '@/agents/core/evidence/record-store.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';
import { destinationRecordFile, spoolBaseRoot } from './spool-paths.js';

function asDestination(value: unknown): SessionAnalyticsDestination | null {
  if (!value || typeof value !== 'object') return null;
  const { project, environmentUrl, owner } = value as Record<string, unknown>;
  if (typeof project !== 'string' || typeof environmentUrl !== 'string' || typeof owner !== 'string') return null;
  // A destination names an environment and an owner: a record with either empty would bind the session to a segment no
  // signed-in proxy ever matches.
  if (!environmentUrl.trim() || !owner.trim()) return null;
  return { project, environmentUrl, owner };
}

/** The destination recorded for `sessionId`; `null` when none is recorded or the record is unreadable. */
export async function readSessionDestination(sessionId: string): Promise<SessionAnalyticsDestination | null> {
  if (!isSafeSessionId(sessionId)) return null;
  try {
    return asDestination(JSON.parse(await readFile(destinationRecordFile(sessionId), 'utf-8')));
  } catch {
    return null;
  }
}

/**
 * The destination `sessionId` is spooled with: the recorded one, else `configured`, recorded now with an exclusive
 * create so two concurrent first posts agree on one. The record is written to a temp file and linked into place, so
 * no reader ever sees a partial record and an interrupted write leaves no record behind. An unreadable record is left as it
 * is and `configured` is used.
 * A session id that is not a safe file name (it may come from a request body) or a `configured` destination with no
 * environment or owner is never recorded: `configured` is answered and no path is built from the id.
 */
export async function claimSessionDestination(
  sessionId: string,
  configured: SessionAnalyticsDestination
): Promise<SessionAnalyticsDestination> {
  const recorded = await readSessionDestination(sessionId);
  if (recorded) return recorded;
  const own: SessionAnalyticsDestination = {
    project: configured.project,
    environmentUrl: configured.environmentUrl,
    owner: configured.owner,
  };
  if (!isSafeSessionId(sessionId) || !asDestination(own)) return own;
  try {
    await mkdir(spoolBaseRoot(), { recursive: true, mode: 0o700 });
    // Strict: where a hard link is unsupported nothing is recorded, rather than an exclusive create a reader could see
    // half-written.
    if ((await publish(destinationRecordFile(sessionId), JSON.stringify(own), { strict: true })) === 'won') return own;
    return (await readSessionDestination(sessionId)) ?? own;
  } catch (err) {
    logger.debug(
      '[otlp-spool] session destination record not written',
      ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' })
    );
    return own;
  }
}
