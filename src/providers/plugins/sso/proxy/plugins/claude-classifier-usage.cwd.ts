import { listHookRecords } from './otlp-spool/copilot-usage-spool.js';
import { TEMPLATE_FIELDS } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.usage.js';

const CACHE_TTL_MS = 2000;

interface CacheEntry {
  fields: Record<string, unknown> | undefined;
  cachedAt: number;
}

const cache = new Map<string, CacheEntry>();

/**
 * Folds events in order into one record.
 * - A non-empty string cwd field overwrites the result's cwd.
 * - A non-empty string new_cwd field overwrites that same cwd field instead.
 * - Merges any TEMPLATE_FIELDS key the event carries (last-write-wins).
 * - All other fields ignored.
 */
export function mergeHookRecordFields(events: Record<string, unknown>[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const event of events) {
    // Handle cwd and new_cwd fields
    if (typeof event.new_cwd === 'string' && event.new_cwd.length > 0) {
      result.cwd = event.new_cwd;
    } else if (typeof event.cwd === 'string' && event.cwd.length > 0) {
      result.cwd = event.cwd;
    }

    // Handle TEMPLATE_FIELDS
    for (const field of TEMPLATE_FIELDS) {
      if (event[field] !== undefined) {
        result[field] = event[field];
      }
    }
  }

  return result;
}

/**
 * This process's short-lived cached merge for sessionId.
 * On cache hit (within TTL), returns the cached entry.
 * On cache miss or stale entry, calls listHookRecords, merges via mergeHookRecordFields,
 * caches the result (even undefined), and returns it.
 */
export async function resolveSessionHookFields(
  sessionId: string
): Promise<Record<string, unknown> | undefined> {
  const now = Date.now();
  const cached = cache.get(sessionId);

  if (cached !== undefined && now - cached.cachedAt < CACHE_TTL_MS) {
    return cached.fields;
  }

  // Cache miss or stale; re-read from disk
  const records = await listHookRecords(sessionId);
  const fields = records.length > 0 ? mergeHookRecordFields(records) : undefined;

  // Cache the result (even undefined)
  cache.set(sessionId, { fields, cachedAt: now });

  return fields;
}

/**
 * Returns (await resolveSessionHookFields(sessionId))?.cwd if it's a non-empty string, else undefined.
 */
export async function resolveSessionCwd(sessionId: string): Promise<string | undefined> {
  const fields = await resolveSessionHookFields(sessionId);
  const cwd = fields?.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) {
    return cwd;
  }
  return undefined;
}

/**
 * Drops this process's cached entry for sessionId so the next call forces a fresh disk read.
 */
export function invalidateSessionHookFieldsCache(sessionId: string): void {
  cache.delete(sessionId);
}
