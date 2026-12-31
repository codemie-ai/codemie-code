/**
 * Read-only probe of OpenCode storage for `--resume`: does a `ses_*` id exist, and when was it
 * last updated. Reads only the ids it is given, never searches storage (NG4).
 */

import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { dirname, join } from 'path';
import { SCHEMA_TABLES } from './opencode.sqlite-reader.js';
import { queryDbStrict } from './opencode.sqlite-strict.js';

export type StorageProbe =
  | { state: 'absent' }
  | { state: 'unreadable'; reason: string }
  | { state: 'ok'; updated: Map<string, number> };

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Times from opencode.db; `reason` set when the db exists but cannot be read. */
async function probeDb(
  dbPath: string,
  ids: string[],
  updated: Map<string, number>
): Promise<string | undefined> {
  const schema = await queryDbStrict<{ name: string }>(
    dbPath,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [SCHEMA_TABLES.v2.session]
  );
  if (!schema.ok) return schema.reason;
  const table = schema.rows.length > 0 ? SCHEMA_TABLES.v2.session : SCHEMA_TABLES.v1.session;

  const rows = await queryDbStrict<{ id: string; time_updated: number | null }>(
    dbPath,
    `SELECT id, time_updated FROM ${table} WHERE id IN (${ids.map(() => '?').join(', ')})`,
    ids
  );
  if (!rows.ok) return rows.reason;
  for (const row of rows.rows) {
    updated.set(row.id, row.time_updated ?? 0);
  }
  return undefined;
}

/** Times from v1 JSON sessions `<storage>/session/<project>/<id>.json`. */
async function probeJson(
  storagePath: string,
  ids: string[],
  updated: Map<string, number>
): Promise<string | undefined> {
  const sessionRoot = join(storagePath, 'session');
  let projects: string[];
  try {
    projects = await readdir(sessionRoot);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : reasonOf(error);
  }

  let failure: string | undefined;
  for (const project of projects) {
    for (const id of ids) {
      if (updated.has(id)) continue;
      let text: string;
      try {
        text = await readFile(join(sessionRoot, project, `${id}.json`), 'utf-8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') failure = reasonOf(error);
        continue;
      }
      try {
        const parsed = JSON.parse(text) as { time?: { updated?: number } };
        updated.set(id, parsed.time?.updated ?? 0);
      } catch (error) {
        failure = reasonOf(error);
      }
    }
  }
  return failure;
}

/**
 * Look the given ids up in the storage next to `storagePath`. `ok` when at least one id is found
 * (with its update time); otherwise `unreadable` if any read failed, else `absent`.
 */
export async function probeSessions(storagePath: string, ids: string[]): Promise<StorageProbe> {
  const dbPath = join(dirname(storagePath), 'opencode.db');
  const hasDb = existsSync(dbPath);
  if (ids.length === 0 || (!hasDb && !existsSync(storagePath))) {
    return { state: 'absent' };
  }

  const updated = new Map<string, number>();
  const failures: string[] = [];
  if (hasDb) {
    const reason = await probeDb(dbPath, ids, updated);
    if (reason) failures.push(reason);
  }
  const jsonReason = await probeJson(storagePath, ids, updated);
  if (jsonReason) failures.push(jsonReason);

  if (updated.size > 0) return { state: 'ok', updated };
  if (failures.length > 0) return { state: 'unreadable', reason: failures[0] };
  return { state: 'absent' };
}
