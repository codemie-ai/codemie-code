/**
 * The destination a session is spooled with: recorded once, by the first session proxy that spools the session, and
 * kept for every later post of the same session id (a resumed session stays in its first destination's segment).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';
import { destinationRecordFile, spoolBaseRoot } from './spool-paths.js';

function asDestination(value: unknown): SessionAnalyticsDestination | null {
  if (!value || typeof value !== 'object') return null;
  const { project, environmentUrl, owner } = value as Record<string, unknown>;
  if (typeof project !== 'string' || typeof environmentUrl !== 'string' || typeof owner !== 'string') return null;
  return { project, environmentUrl, owner };
}

/** The destination recorded for `sessionId`; `null` when none is recorded or the record is unreadable. */
export async function readSessionDestination(sessionId: string): Promise<SessionAnalyticsDestination | null> {
  try {
    return asDestination(JSON.parse(await readFile(destinationRecordFile(sessionId), 'utf-8')));
  } catch {
    return null;
  }
}

/**
 * The destination `sessionId` is spooled with: the recorded one, else `configured`, recorded now with an exclusive
 * create so two concurrent first posts agree on one. An unreadable record is left as it is and `configured` is used.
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
  try {
    await mkdir(spoolBaseRoot(), { recursive: true, mode: 0o700 });
    await writeFile(destinationRecordFile(sessionId), JSON.stringify(own), { flag: 'wx', mode: 0o600 });
    return own;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return (await readSessionDestination(sessionId)) ?? own;
    logger.debug(
      '[otlp-spool] session destination record not written',
      ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' })
    );
    return own;
  }
}
