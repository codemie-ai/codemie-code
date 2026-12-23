/**
 * One record per factory-floor decision (EPMCDME-18923).
 *
 * The floor keeps cumulative counts in `SDLC_ANALYTICS_FLOOR` (`resolveFloorFields`), which every hook
 * inherits. A snapshot on `Stop`/`SessionEnd` alone loses a hold followed by a killed terminal and does
 * not show when each decision happened, so every hook diffs the counts against what was already sent for
 * the session and adds one `agent.floor.decision` record (`floor_kind`, `floor_outcome`, `occurrence`) per
 * new hold, ask or skip, and one `agent.floor.cli` record (`floor_cli`) per session once the floor knows the
 * MR/PR CLI state. The `floor_` prefix keeps these fields apart from any hook field, so the prompt-reduction
 * keep-list (`hook-event-keep-list.ts`) can keep them by name. The hook time is the record's timestamp: the first hook that sees a decision reports it.
 *
 * The floor's counts start again at every start of the floor (a resumed session runs in a new process,
 * and `/clear` empties them), so they can come back at or above what was sent. The floor names each
 * start with its `start` token: a token other than the cursor's starts every count from zero, while the
 * occurrence numbers go on. A decision of a named start also carries `floor_start` and `floor_seq`, its
 * place in that start's count, and its id is built from those two: a lost cursor numbers the occurrences
 * from one again, yet a re-sent decision keeps its id and a later start's never takes an earlier one's.
 * A floor that writes no token is diffed as before, a count below the one last seen being a new start,
 * and its id is the occurrence.
 *
 * The cursor, `~/.codemie/analytics/state/<sessionId>.floor.json`, sits beside (and independent of) the
 * transcript parse state and is saved only after the batch was accepted, as the Cowork cursor is. It
 * takes no lock: two hooks that read the same cursor send the same records, with the same ids
 * (`claude-code-otlp.event-id.ts`), so the backend keeps one row.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '@/utils/logger.js';
import { getCodemiePath } from '@/utils/paths.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { resolveFloorFields } from '@/agents/core/event-fields/floor-fields.js';

export const FLOOR_DECISION_EVENT_TYPE = 'agent.floor.decision';
export const FLOOR_CLI_EVENT_TYPE = 'agent.floor.cli';

/** The outcomes that are a decision; `error` stays in the `floor` snapshot only. */
const DECISION_OUTCOMES = ['hold', 'ask', 'skip'] as const;
/** Bounds one hook's batch; the rest goes out with the next hook. */
const MAX_RECORDS_PER_CHECK = 100;

interface FloorCursor {
  /** Per `<kind>:<outcome>`: the floor's count last seen, and the occurrences sent so far. */
  decisions: Record<string, { seen: number; sent: number }>;
  cliSent: boolean;
  /** The floor's `start` token the `seen` counts belong to; absent until a floor wrote one. */
  start?: string;
}

export interface FloorDecisionCheck {
  events: Record<string, unknown>[];
  /** Saves the cursor when `accepted`; never throws. */
  finalize: (accepted: boolean) => Promise<void>;
}

const EMPTY_CHECK: FloorDecisionCheck = { events: [], finalize: async () => {} };

function cursorPath(sessionId: string): string {
  return getCodemiePath('analytics', 'state', `${sessionId}.floor.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The saved cursor; an absent or malformed one is an empty cursor (its records are re-sent with the same ids). */
async function loadFloorCursor(sessionId: string): Promise<FloorCursor> {
  const cursor: FloorCursor = { decisions: {}, cliSent: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cursorPath(sessionId), 'utf-8'));
  } catch {
    return cursor;
  }
  if (!isRecord(parsed)) {
    return cursor;
  }
  if (isRecord(parsed['decisions'])) {
    for (const [key, entry] of Object.entries(parsed['decisions'])) {
      if (isRecord(entry) && isCount(entry['seen']) && isCount(entry['sent'])) {
        cursor.decisions[key] = { seen: entry['seen'], sent: entry['sent'] };
      }
    }
  }
  cursor.cliSent = parsed['cliSent'] === true;
  if (typeof parsed['start'] === 'string') {
    cursor.start = parsed['start'];
  }
  return cursor;
}

/** Through a temp file of this process and a rename, so neither a reader nor a sibling hook sees half of it. */
async function saveFloorCursor(sessionId: string, cursor: FloorCursor): Promise<void> {
  const path = cursorPath(sessionId);
  const tmpPath = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmpPath, JSON.stringify(cursor), 'utf-8');
  await rename(tmpPath, path);
}

/**
 * The floor records this hook adds for `sessionId`, and the cursor commit for its batch. Never throws:
 * an unset or unknown floor value, or a failure, adds nothing.
 */
export async function openFloorDecisionCheck(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<FloorDecisionCheck> {
  const { floor } = resolveFloorFields(env);
  if (!floor) {
    return EMPTY_CHECK;
  }
  try {
    const cursor = await loadFloorCursor(sessionId);
    // Another start of the floor: none of its counts was seen yet. A cursor with no token takes the floor's over.
    const restarted = floor.start !== undefined && cursor.start !== undefined && floor.start !== cursor.start;
    const seenBefore = (key: string) => (restarted ? 0 : (cursor.decisions[key]?.seen ?? 0));
    const next: FloorCursor = {
      decisions: Object.fromEntries(
        Object.entries(cursor.decisions).map(([key, entry]) => [key, { seen: seenBefore(key), sent: entry.sent }])
      ),
      cliSent: cursor.cliSent,
      ...((floor.start ?? cursor.start) !== undefined ? { start: floor.start ?? cursor.start } : {}),
    };
    const events: Record<string, unknown>[] = [];

    for (const [kind, row] of Object.entries(floor.counts)) {
      for (const outcome of DECISION_OUTCOMES) {
        const count = row[outcome];
        if (count === undefined) {
          continue;
        }
        const key = `${kind}:${outcome}`;
        const sent = cursor.decisions[key]?.sent ?? 0;
        const seen = seenBefore(key);
        // A count below the one last seen: the floor started its counts again (a floor that writes no token).
        const base = count >= seen ? seen : 0;
        const added = Math.min(count - base, MAX_RECORDS_PER_CHECK - events.length);
        for (let i = 1; i <= added; i++) {
          events.push({
            type: FLOOR_DECISION_EVENT_TYPE,
            session_id: sessionId,
            floor_kind: kind,
            floor_outcome: outcome,
            occurrence: sent + i,
            ...(floor.start !== undefined ? { floor_start: floor.start, floor_seq: base + i } : {}),
          });
        }
        next.decisions[key] = { seen: base + added, sent: sent + added };
      }
    }

    if (!cursor.cliSent && Object.keys(floor.cli).length > 0) {
      events.push({ type: FLOOR_CLI_EVENT_TYPE, session_id: sessionId, floor_cli: floor.cli });
      next.cliSent = true;
    }

    if (events.length === 0) {
      // Nothing to send, so nothing waits on a send: a new token (or zeroed counts) is kept at once.
      if (next.start !== cursor.start) {
        await saveFloorCursor(sessionId, next);
      }
      return EMPTY_CHECK;
    }
    return {
      events,
      finalize: async (accepted: boolean) => {
        if (!accepted) {
          return;
        }
        try {
          await saveFloorCursor(sessionId, next);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.debug('[claude-code-otlp] could not save the floor decision cursor', ...sanitizeLogArgs({ sessionId, err: msg }));
        }
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.debug('[claude-code-otlp] floor decision check failed', ...sanitizeLogArgs({ sessionId, err: msg }));
    return EMPTY_CHECK;
  }
}
