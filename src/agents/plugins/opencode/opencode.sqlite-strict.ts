/**
 * Strict read-only SQLite helpers for OpenCode storage: they tell an unreadable database from an
 * empty result, which the lenient reader in opencode.sqlite-reader.ts deliberately does not.
 */

import { exec } from '../../../utils/exec.js';

/** Values accepted as bound SQL parameters. */
export type SqlParam = string | number;

/** Read-only node:sqlite query that lets the failure (including a missing node:sqlite) propagate. */
export async function queryDbViaNativeStrict<T>(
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
 * Escape a string for safe use in SQL single-quoted literals.
 * Only needed for the sqlite3 CLI fallback, which cannot bind parameters.
 */
function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Inline bound parameters into a SQL string for the sqlite3 CLI fallback,
 * which has no parameter-binding interface.
 */
export function inlineParams(sql: string, params: SqlParam[]): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    const value = params[index++];
    return typeof value === 'number' ? String(value) : `'${escapeSqlString(String(value))}'`;
  });
}

/** Outcome of {@link queryDbStrict}: rows, or the reason the database could not be queried. */
export type StrictQueryResult<T> = { ok: true; rows: T[] } | { ok: false; reason: string };

/**
 * Read-only query that tells an unreadable database from an empty result.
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
