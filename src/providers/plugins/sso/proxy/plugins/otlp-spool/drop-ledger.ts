import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '@/utils/logger.js';
import { getCodemiePath } from '@/utils/paths.js';

/**
 * When analytics data was last dropped at the retention bound, kept in `last-drop.json` (a single timestamp, no
 * reason, no content). The status of the session that recorded the drop is deleted soon after it drains, so without
 * this file `codemie proxy doctor` would stop showing the drop.
 */

/** A recorded drop older than this is no longer shown. */
const LAST_DROP_RETENTION_MS = 7 * 24 * 60 * 60_000;

function lastDropFile(): string {
  return getCodemiePath('analytics', 'state', 'last-drop.json');
}

/** Records that data was dropped at `at` (epoch ms). Best effort: it must never break delivery. */
export async function recordDrop(at: number = Date.now()): Promise<void> {
  try {
    await mkdir(dirname(lastDropFile()), { recursive: true });
    await writeFile(lastDropFile(), JSON.stringify({ at }), 'utf-8');
  } catch (error) {
    logger.debug('[otlp-spool] could not record the drop time:', error);
  }
}

/** When data was last dropped (epoch ms); undefined when never, unreadable (also a torn write), or too old. */
export async function readLastDrop(now: number = Date.now()): Promise<number | undefined> {
  try {
    const { at } = JSON.parse(await readFile(lastDropFile(), 'utf-8')) as { at?: unknown };
    return typeof at === 'number' && Number.isFinite(at) && now - at < LAST_DROP_RETENTION_MS ? at : undefined;
  } catch {
    return undefined;
  }
}
