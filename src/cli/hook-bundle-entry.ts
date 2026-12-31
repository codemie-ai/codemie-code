// Silences the logger console first: ES modules evaluate in import order, and the modules below log at import time.
import './hook-bundle-silence.js';
import { logger } from '../utils/logger.js';
import { hasPendingMigrations } from '../migrations/pending-check.js';
import { runHookEntry } from './hook-entry.js';

/**
 * The entry of dist/cli/hook.bundle.mjs (scripts/bundle-hook.mjs): everything bin/codemie.js does for a `hook` run,
 * then the hook entry itself. The hook never checks for an update, shows a notice or relaunches, so none of that is here.
 */

// Pending migrations run silently, as they do for a hook through bin/codemie.js; a failure never blocks the hook.
try {
  if (await hasPendingMigrations()) {
    // The migrations (and the configuration and provider modules they use) load only when one has to run.
    const { MigrationRunner } = await import('../migrations/index.js');
    await MigrationRunner.runPending({ silent: true });
  }
} catch (error) {
  logger.warn('Warning: Migration failed:', error instanceof Error ? error.message : String(error));
}

await runHookEntry(process.argv);
