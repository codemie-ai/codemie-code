import { MigrationTracker } from './tracker.js';
import { MIGRATION_IDS } from './migration-ids.js';

/**
 * Whether a migration is not yet recorded as applied: the answer of `MigrationRunner.hasPending()` without importing
 * the migrations (which pull in the configuration and provider modules).
 */
export async function hasPendingMigrations(): Promise<boolean> {
  const history = await MigrationTracker.loadHistory();
  const applied = new Set(history.migrations.filter(record => record.success).map(record => record.id));
  return MIGRATION_IDS.some(id => !applied.has(id));
}
