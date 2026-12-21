/**
 * OpenCode SQLite Reader
 *
 * Reads session/message/part data from OpenCode's SQLite database (opencode.db).
 *
 * OpenCode migrated from file-based storage (JSON in storage/session/, storage/message/,
 * storage/part/) to SQLite. This module provides read access to the new format.
 *
 * Query strategy (in priority order):
 * 1. node:sqlite — Node.js built-in (22.5+, no external tools required)
 * 2. sqlite3 CLI — fallback for older Node.js versions
 *
 * Usage: Called once at session end (not performance-critical).
 */

import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { commandExists } from '../../../utils/processes.js';
import { exec } from '../../../utils/exec.js';
import { logger } from '../../../utils/logger.js';
import type {
  OpenCodeSession,
  OpenCodeMessage,
  OpenCodeUserMessage,
  OpenCodeAssistantMessage,
  OpenCodePart,
} from './opencode-message-types.js';
import { V2_CONVERSATION_TYPES, messageFromV2Row, partsFromV2Row, type V2MessageRow } from './opencode.storage-v2.js';

/**
 * Check if SQLite reading is available on this system.
 *
 * Prefers node:sqlite (Node.js 22.5+, no external tools required).
 * Falls back to checking for the sqlite3 CLI binary.
 */
export async function isSqliteAvailable(): Promise<boolean> {
  // Try node:sqlite first (Node.js 22.5+, no external tools required)
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return typeof DatabaseSync === 'function';
  } catch {
    // node:sqlite not available (Node.js < 22.5)
  }
  // Fall back to sqlite3 CLI
  return commandExists('sqlite3');
}

/**
 * Get the path to opencode.db given a storage path.
 *
 * OpenCode's DB lives one level above storage/:
 *   ~/.codemie/opencode-storage/opencode/opencode.db
 *   ~/.codemie/opencode-storage/opencode/storage/  (storagePath)
 *
 * @param storagePath - The storage/ directory path
 * @returns Path to opencode.db, or null if not found
 */
export function getDbPathFromStorage(storagePath: string): string | null {
  const dbPath = join(dirname(storagePath), 'opencode.db');
  return existsSync(dbPath) ? dbPath : null;
}

/** Values accepted as bound SQL parameters. */
type SqlParam = string | number;

/**
 * Execute a read-only SQLite query using Node.js native node:sqlite (Node.js 22.5+).
 *
 * The database is opened READ-ONLY: codemie-opencode reads the user's live
 * ~/.local/share/opencode/opencode.db, which the plain `opencode` binary may be
 * writing to concurrently. Opening read-write risks lock contention and, worse,
 * WAL recovery writes into a database we do not own.
 *
 * @returns Parsed rows, or null if node:sqlite is unavailable or the query fails
 */
async function queryDbViaNative<T>(
  dbPath: string,
  sql: string,
  params: SqlParam[]
): Promise<T[] | null> {
  try {
    return await queryDbViaNativeStrict<T>(dbPath, sql, params);
  } catch {
    return null;
  }
}

/** {@link queryDbViaNative} that lets the failure (including a missing node:sqlite) propagate. */
async function queryDbViaNativeStrict<T>(
  dbPath: string,
  sql: string,
  params: SqlParam[]
): Promise<T[]> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const stmt = db.prepare(sql);
    return stmt.all(...params) as unknown as T[];
  } finally {
    db.close();
  }
}

/**
 * Inline bound parameters into a SQL string for the sqlite3 CLI fallback,
 * which has no parameter-binding interface.
 */
function inlineParams(sql: string, params: SqlParam[]): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    const value = params[index++];
    return typeof value === 'number' ? String(value) : `'${escapeSqlString(String(value))}'`;
  });
}

/**
 * Execute a read-only SQLite query and return parsed JSON rows.
 *
 * Tries node:sqlite first (Node.js 22.5+, no external tools required).
 * Falls back to the sqlite3 CLI if node:sqlite is unavailable.
 *
 * @param dbPath - Path to the SQLite database
 * @param sql - SQL query with `?` placeholders
 * @param params - Values bound to the placeholders
 * @returns Parsed rows as an array of objects
 */
async function queryDb<T>(dbPath: string, sql: string, params: SqlParam[] = []): Promise<T[]> {
  // Try native node:sqlite first (no external tool required)
  const nativeResult = await queryDbViaNative<T>(dbPath, sql, params);
  if (nativeResult !== null) {
    return nativeResult;
  }

  // Fallback to sqlite3 CLI
  try {
    const result = await exec('sqlite3', ['-json', '-readonly', dbPath, inlineParams(sql, params)], {
      timeout: 10_000,
    });

    if (result.code !== 0) {
      logger.debug(`[sqlite-reader] sqlite3 exited with code ${result.code}: ${result.stderr}`);
      return [];
    }

    const output = result.stdout.trim();
    if (!output || output === '[]') {
      return [];
    }

    return JSON.parse(output) as T[];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.debug(`[sqlite-reader] Query failed: ${msg}`);
    return [];
  }
}

/** Outcome of {@link queryDbStrict}: rows, or the reason the database could not be queried. */
export type StrictQueryResult<T> = { ok: true; rows: T[] } | { ok: false; reason: string };

/**
 * Read-only query that, unlike {@link queryDb}, tells an unreadable database from an empty result.
 * Tries node:sqlite, then the sqlite3 CLI only when node:sqlite itself is unavailable.
 */
export async function queryDbStrict<T>(
  dbPath: string,
  sql: string,
  params: SqlParam[] = []
): Promise<StrictQueryResult<T>> {
  try {
    return { ok: true, rows: await queryDbViaNativeStrict<T>(dbPath, sql, params) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_UNKNOWN_BUILTIN_MODULE') {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  try {
    const result = await exec('sqlite3', ['-json', '-readonly', dbPath, inlineParams(sql, params)], {
      timeout: 10_000,
    });
    if (result.code !== 0) {
      return { ok: false, reason: result.stderr.trim() || `sqlite3 exited with code ${result.code}` };
    }
    const output = result.stdout.trim();
    return { ok: true, rows: output ? (JSON.parse(output) as T[]) : [] };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The two table layouts opencode.db can hold. OpenCode v2 writes `session_v2` / `session_message`;
 * v1 (the built-in codemie-code agent) writes `session` / `message` / `part`. A database upgraded
 * from v1 keeps its old tables with stale rows, so v2 wins whenever its tables exist.
 */
export type StorageSchema = 'v1' | 'v2';

export const SCHEMA_TABLES: Record<StorageSchema, { session: string; message: string }> = {
  v1: { session: 'session', message: 'message' },
  v2: { session: 'session_v2', message: 'session_message' },
};

async function storageSchema(dbPath: string): Promise<StorageSchema> {
  const rows = await queryDb<{ name: string }>(
    dbPath,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [SCHEMA_TABLES.v2.session]
  );
  return rows.length > 0 ? 'v2' : 'v1';
}

/** The conversation rows (`user`, `assistant`) of a v2 session, in sequence order. */
async function readV2ConversationRows(dbPath: string, sessionId: string): Promise<V2MessageRow[]> {
  return queryDb<V2MessageRow>(
    dbPath,
    `SELECT id, session_id, type, data FROM ${SCHEMA_TABLES.v2.message} ` +
    `WHERE session_id = ? AND type IN (${V2_CONVERSATION_TYPES.map(() => '?').join(', ')}) ORDER BY seq ASC`,
    [sessionId, ...V2_CONVERSATION_TYPES]
  );
}

/**
 * Raw row shape from the session table (same columns in both layouts).
 * OpenCode uses normalized columns (no JSON `data` blob for sessions).
 */
interface SessionRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  slug: string;
  directory: string;
  title: string;
  version: string;
  time_created: number;
  time_updated: number;
}

/**
 * Raw row shape from the `message` table.
 */
interface MessageRow {
  id: string;
  session_id: string;
  data: string; // JSON blob
}

/**
 * Raw row shape from the `part` table.
 */
interface PartRow {
  id: string;
  message_id: string;
  session_id: string;
  data: string; // JSON blob
}

/**
 * Read sessions from the SQLite database.
 *
 * Age, directory and row-count predicates are pushed into SQL rather than
 * applied in JS: this query runs on every incremental-sync tick against the
 * user's live database, which can hold thousands of sessions across every
 * project they have ever opened.
 *
 * @param dbPath - Path to opencode.db
 * @param options - Optional filtering: `id` (that session alone), else `updatedSince` (sessions
 *   updated at or after it, any age), else `maxAgeDays` by creation; then `cwd`, `limit`
 * @returns Array of OpenCodeSession objects, newest first
 */
export async function readSessionsFromDb(
  dbPath: string,
  options?: { maxAgeDays?: number; cwd?: string; limit?: number; id?: string; updatedSince?: number }
): Promise<OpenCodeSession[]> {
  const normalizedCwd = options?.cwd?.replace(/\/+$/, '');
  const conditions: string[] = [];
  const params: SqlParam[] = [];
  if (options?.id !== undefined) {
    conditions.push('id = ?');
    params.push(options.id);
  } else if (options?.updatedSince !== undefined) {
    conditions.push('time_updated >= ?');
    params.push(options.updatedSince);
  } else {
    conditions.push('(time_created IS NULL OR time_created >= ?)');
    params.push(Date.now() - (options?.maxAgeDays ?? 30) * 24 * 60 * 60 * 1000);
  }

  if (normalizedCwd) {
    // OpenCode stores `directory` without a trailing separator; accept both forms.
    conditions.push('(directory = ? OR directory = ?)');
    params.push(normalizedCwd, `${normalizedCwd}/`);
  }

  const tables = SCHEMA_TABLES[await storageSchema(dbPath)];
  let sql =
    `SELECT id, project_id, parent_id, slug, directory, title, version, time_created, time_updated ` +
    `FROM ${tables.session} WHERE ${conditions.join(' AND ')} ORDER BY time_created DESC`;

  if (options?.limit && options.limit > 0) {
    sql += ' LIMIT ?';
    params.push(options.limit);
  }

  const rows = await queryDb<SessionRow>(dbPath, sql, params);

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    directory: row.directory || '',
    time: {
      created: row.time_created ?? 0,
      updated: row.time_updated ?? 0,
    },
    projectID: row.project_id,
    ...(row.parent_id && { parentID: row.parent_id }),
    slug: row.slug,
    version: row.version,
  }));
}

/** Of `sessionIds`, those with a message created in `[since, until)` (no upper bound when `until` is undefined). */
export async function readSessionIdsWithMessages(
  dbPath: string,
  sessionIds: string[],
  window: { since: number; until?: number }
): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const until = window.until === undefined ? '' : ' AND time_created < ?';
  const tables = SCHEMA_TABLES[await storageSchema(dbPath)];
  const rows = await queryDb<{ session_id: string }>(
    dbPath,
    `SELECT DISTINCT session_id FROM ${tables.message} WHERE session_id IN (${sessionIds.map(() => '?').join(', ')}) AND time_created >= ?${until}`,
    [...sessionIds, window.since, ...(window.until === undefined ? [] : [window.until])]
  );
  return new Set(rows.map((row) => row.session_id));
}

/**
 * Escape a string for safe use in SQL single-quoted literals.
 * Only needed for the sqlite3 CLI fallback, which cannot bind parameters.
 */
function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Read messages for a session from the SQLite database.
 *
 * @param dbPath - Path to opencode.db
 * @param sessionId - The OpenCode session ID
 * @returns Array of OpenCodeMessage objects sorted by creation time
 */
export async function readMessagesFromDb(
  dbPath: string,
  sessionId: string
): Promise<OpenCodeMessage[]> {
  if (await storageSchema(dbPath) === 'v2') {
    const rows = await readV2ConversationRows(dbPath, sessionId);
    return rows.flatMap((row) => {
      try {
        return [messageFromV2Row(row)];
      } catch {
        logger.debug(`[sqlite-reader] Failed to parse message row: ${row.id}`);
        return [];
      }
    });
  }

  const rows = await queryDb<MessageRow>(
    dbPath,
    `SELECT id, session_id, data FROM message WHERE session_id = ?`,
    [sessionId]
  );

  const messages: OpenCodeMessage[] = [];

  for (const row of rows) {
    try {
      const data = JSON.parse(row.data) as Record<string, unknown>;
      const role = data.role as string;
      const time = data.time as { created?: number; completed?: number } | undefined;

      const base = {
        id: row.id,
        sessionID: row.session_id,
        time: {
          created: time?.created ?? 0,
          ...(typeof time?.completed === 'number' && { completed: time.completed }),
        },
      };

      if (role === 'assistant') {
        // NOTE: token/cost columns are deliberately NOT carried across.
        // codemie-claude sends no token or cost fields on any metric, and
        // codemie-opencode mirrors that exactly. See MetricDelta in
        // src/agents/core/metrics/types.ts.
        const msg: OpenCodeAssistantMessage = {
          ...base,
          role: 'assistant',
          providerID: data.providerID as string | undefined,
          modelID: data.modelID as string | undefined,
          path: data.path as string[] | undefined,
          agent: data.agent as string | undefined,
          error: data.error as OpenCodeAssistantMessage['error'],
        };
        messages.push(msg);
      } else {
        const msg: OpenCodeUserMessage = {
          ...base,
          role: 'user',
          agent: data.agent as string | undefined,
          model: data.model as OpenCodeUserMessage['model'],
        };
        messages.push(msg);
      }
    } catch {
      logger.debug(`[sqlite-reader] Failed to parse message row: ${row.id}`);
    }
  }

  // Sort by creation time
  return messages.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
}

/**
 * The `time_created` / `time_updated` of every message and part row of a session: a part
 * (a running tool) is written later than its message's own times.
 */
export async function readRowTimesFromDb(dbPath: string, sessionId: string): Promise<number[]> {
  // v2 has no separate part rows: a running tool updates its own message row.
  const rows = await storageSchema(dbPath) === 'v2'
    ? await queryDb<{ time_created: number | null; time_updated: number | null }>(
        dbPath,
        `SELECT time_created, time_updated FROM ${SCHEMA_TABLES.v2.message} WHERE session_id = ?`,
        [sessionId]
      )
    : await queryDb<{ time_created: number | null; time_updated: number | null }>(
        dbPath,
        `SELECT time_created, time_updated FROM message WHERE session_id = ? ` +
        `UNION ALL SELECT time_created, time_updated FROM part WHERE session_id = ?`,
        [sessionId, sessionId]
      );
  return rows.flatMap((row) => [row.time_created, row.time_updated])
    .filter((time): time is number => typeof time === 'number');
}

/**
 * Read all parts for a session from the SQLite database, grouped by message ID.
 *
 * Does a single bulk query for all parts in the session, then groups by message_id.
 * This is more efficient than querying per-message.
 *
 * @param dbPath - Path to opencode.db
 * @param sessionId - The OpenCode session ID
 * @returns Map of messageId -> OpenCodePart[]
 */
export async function readAllPartsForSessionFromDb(
  dbPath: string,
  sessionId: string
): Promise<Record<string, OpenCodePart[]>> {
  if (await storageSchema(dbPath) === 'v2') {
    const partsMap: Record<string, OpenCodePart[]> = {};
    for (const row of await readV2ConversationRows(dbPath, sessionId)) {
      try {
        partsMap[row.id] = partsFromV2Row(row);
      } catch {
        logger.debug(`[sqlite-reader] Failed to parse message row: ${row.id}`);
      }
    }
    return partsMap;
  }

  const rows = await queryDb<PartRow>(
    dbPath,
    `SELECT id, message_id, session_id, data FROM part WHERE session_id = ? ORDER BY id ASC`,
    [sessionId]
  );

  const partsMap: Record<string, OpenCodePart[]> = {};

  for (const row of rows) {
    try {
      const data = JSON.parse(row.data) as Record<string, unknown>;

      // Build the part by merging column values with parsed data
      const part = {
        ...data,
        id: row.id,
        messageID: row.message_id,
        sessionID: row.session_id,
      } as OpenCodePart;

      if (!partsMap[row.message_id]) {
        partsMap[row.message_id] = [];
      }
      partsMap[row.message_id].push(part);
    } catch {
      logger.debug(`[sqlite-reader] Failed to parse part row: ${row.id}`);
    }
  }

  return partsMap;
}
