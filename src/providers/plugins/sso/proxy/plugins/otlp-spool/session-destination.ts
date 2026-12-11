/**
 * The destination a session is spooled with: recorded once, by the first session proxy that spools the session, and
 * kept for every later post of the same session id (a resumed session stays in its first destination's segment).
 */
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { publish } from '@/agents/core/evidence/record-store.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';
import { destinationRecordFile, spoolBaseRoot, withSpoolSegment } from './spool-paths.js';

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

/** What `link()` answers on a filesystem that has no hard links. */
const NO_HARD_LINK_CODES: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * The record on a filesystem without hard links: a temp file renamed into place, and only when no file is there (an
 * existing record, readable or not, is left as it is). The rename is atomic, so no reader sees a partial record; it
 * is not exclusive, so two first posts at the same instant can both rename, and each then answers what it reads back.
 */
async function recordByRename(file: string, content: string): Promise<void> {
  if (await access(file).then(() => true, () => false)) return;
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/**
 * The destination `sessionId` is spooled with: the recorded one, else `configured`, recorded now with an exclusive
 * create so two concurrent first posts agree on one. The record is written to a temp file and linked into place, so
 * no reader ever sees a partial record and an interrupted write leaves no record behind; where the filesystem has no
 * hard links the temp file is renamed into place instead (`recordByRename`), so the destination is recorded there
 * too. An unreadable record is left as it is and `configured` is used.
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
    const file = destinationRecordFile(sessionId);
    const content = JSON.stringify(own);
    try {
      // Strict: never the exclusive create of `publish`, which a reader could see half-written.
      if ((await publish(file, content, { strict: true })) === 'won') return own;
    } catch (err) {
      if (!NO_HARD_LINK_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')) throw err;
      await recordByRename(file, content);
    }
    return (await readSessionDestination(sessionId)) ?? own;
  } catch (err) {
    logger.debug(
      '[otlp-spool] session destination record not written',
      ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.name : 'error' })
    );
    return own;
  }
}

/**
 * Runs `fn` with the session's spool resolved to where it belongs: inside the segment of `destination` (claimed for
 * `sessionId` if not already recorded), when `destination` is given — a session proxy's own; at the spool root
 * otherwise — the background daemon, or a launch with no session-proxy destination at all. The same rule
 * `OtlpIntake.inSessionSegment` applies to every hooks/OTLP write it makes; call sites outside that class (the
 * classifier-usage plugin's own reads) use this instead of duplicating it.
 */
export async function withSessionSegment<T>(
  sessionId: string,
  destination: SessionAnalyticsDestination | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!destination) return fn();
  // The id may come from a request body and names a file: one that is not a safe file name is refused here, whatever
  // the caller checked.
  if (!isSafeSessionId(sessionId)) throw new Error('Invalid session id');
  const claimed = await claimSessionDestination(sessionId, destination);
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  return withSpoolSegment(spoolSegment(claimed), fn);
}
