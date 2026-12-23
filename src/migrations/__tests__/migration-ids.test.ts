/**
 * The hook's pending check reads a fixed list of migration ids instead of importing the migrations.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATION_IDS } from '../migration-ids.js';

describe('MIGRATION_IDS', () => {
  it('lists exactly the migrations index.ts registers', async () => {
    const { MigrationRegistry } = await import('../index.js');
    expect([...MIGRATION_IDS].sort()).toEqual(MigrationRegistry.getAll().map(m => m.id).sort());
  });
});

describe('hasPendingMigrations', () => {
  it('answers like MigrationRunner.hasPending() for an empty, a partial and a complete history', async () => {
    const home = mkdtempSync(join(tmpdir(), 'migrations-pending-'));
    process.env.CODEMIE_HOME = home;
    try {
      const { hasPendingMigrations } = await import('../pending-check.js');
      const { MigrationRunner } = await import('../index.js');
      const history = (ids: string[]) => writeFileSync(join(home, 'migrations.json'), JSON.stringify({ version: 1, migrations: ids.map(id => ({ id, appliedAt: 'x', success: true })) }));
      for (const ids of [[], MIGRATION_IDS.slice(1), [...MIGRATION_IDS]]) {
        history(ids);
        expect(await hasPendingMigrations()).toBe(await MigrationRunner.hasPending());
      }
      expect(await hasPendingMigrations()).toBe(false);
    } finally {
      delete process.env.CODEMIE_HOME;
    }
  });
});
