/**
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeDb } from './opencode-db.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { isSqliteAvailable } = await import('../opencode.sqlite-reader.js');
const { probeSessions } = await import('../opencode.resume-storage.js');
const sqliteAvailable = await isSqliteAvailable();

let root: string;
let storage: string;
let dbPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oc-resume-'));
  storage = join(root, 'opencode', 'storage');
  dbPath = join(root, 'opencode', 'opencode.db');
  mkdirSync(storage, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('probeSessions', () => {
  it('returns absent when neither db nor storage dir exists', async () => {
    const result = await probeSessions(join(root, 'nowhere', 'storage'), ['ses_a']);
    expect(result).toEqual({ state: 'absent' });
  });

  it('returns absent when the storage holds none of the ids', async () => {
    expect(await probeSessions(storage, ['ses_a'])).toEqual({ state: 'absent' });
  });

  it('reads time.updated from a v1 JSON session', async () => {
    mkdirSync(join(storage, 'session', 'prj'), { recursive: true });
    writeFileSync(join(storage, 'session', 'prj', 'ses_a.json'), JSON.stringify({ id: 'ses_a', time: { updated: 1234 } }));
    const result = await probeSessions(storage, ['ses_a', 'ses_b']);
    expect(result).toEqual({ state: 'ok', updated: new Map([['ses_a', 1234]]) });
  });

  it('returns unreadable for a corrupt v1 JSON session', async () => {
    mkdirSync(join(storage, 'session', 'prj'), { recursive: true });
    writeFileSync(join(storage, 'session', 'prj', 'ses_a.json'), 'not json{{');
    const result = await probeSessions(storage, ['ses_a']);
    expect(result.state).toBe('unreadable');
  });

  describe.skipIf(!sqliteAvailable)('sqlite', () => {
    it('reads time_updated from the v1 session table', async () => {
      await writeDb(dbPath, `CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
        INSERT INTO session VALUES ('ses_a', 100), ('ses_b', 200), ('ses_c', 300);`);
      const result = await probeSessions(storage, ['ses_a', 'ses_b', 'ses_zzz']);
      expect(result).toEqual({ state: 'ok', updated: new Map([['ses_a', 100], ['ses_b', 200]]) });
    });

    it('prefers session_v2 when it exists', async () => {
      await writeDb(dbPath, `CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
        INSERT INTO session VALUES ('ses_a', 1);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER);
        INSERT INTO session_v2 VALUES ('ses_a', 999);`);
      const result = await probeSessions(storage, ['ses_a']);
      expect(result).toEqual({ state: 'ok', updated: new Map([['ses_a', 999]]) });
    });

    it('returns unreadable for a corrupt db file', async () => {
      writeFileSync(dbPath, 'this is definitely not a sqlite database '.repeat(50));
      const result = await probeSessions(storage, ['ses_a']);
      expect(result.state).toBe('unreadable');
    });
  });
});
