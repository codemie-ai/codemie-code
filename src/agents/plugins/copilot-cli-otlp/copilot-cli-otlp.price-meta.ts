/**
 * Attaches `price_meta` to the `agentStop` pass's usage rows and incremental summary.
 *
 * The meta is keyed by the row's `model` (the billable id, dotted Claude versions dashed) and
 * resolved by its `model_raw` first, which is the id the local Copilot cost report prices by.
 * The daemon's final pass (`copilot-usage-enrichment.ts`) attaches no meta while the stop pass has
 * covered every model: a second producer would only alternate with the stop pass's summaries. It
 * attaches one only for a model the stop pass never saw ({@link attachFinalPassPriceMeta}): a client
 * that writes no per-request usage records has its last message held back by the stop hook, so a
 * model first used there appears only in the daemon's final slice.
 */

import { logger } from '@/utils/logger.js';
import { buildPriceMeta, type PriceMeta } from '@/utils/price-meta.js';
import { nextPriceMeta } from '@/utils/price-meta-coverage.js';
import { USAGE_REQUEST_EVENT_TYPE } from './copilot-cli-otlp.request-usage.js';

export interface PassPriceMeta {
  /** Every model seen so far (priceable or not); persisted as `SessionState.priceMetaModels`. */
  covered: string[];
  /** The incremental summary's meta: every covered model the CLI can price. */
  summaryMeta: PriceMeta | null;
}

function lookupsOf(rows: Record<string, unknown>[]): Map<string, string | undefined> {
  const lookups = new Map<string, string | undefined>();
  for (const row of rows) {
    const model = row['model'];
    if (row['type'] !== USAGE_REQUEST_EVENT_TYPE || typeof model !== 'string' || lookups.has(model)) continue;
    const raw = row['model_raw'];
    lookups.set(model, typeof raw === 'string' && raw !== '' ? raw : undefined);
  }
  return lookups;
}

/**
 * Mutates: puts `price_meta` on the first usage row in `rows` when the pass introduces a model not
 * in `covered`; that meta covers every model seen so far. `summaryModels` (the summary's
 * `counters.models` keys, billable ids) join the summary meta. When the meta cannot be built,
 * `covered` is returned unchanged (nothing was sent, so the next pass tries again).
 */
export function attachPassPriceMeta(
  rows: Record<string, unknown>[],
  covered: readonly string[] | undefined,
  summaryModels: Iterable<string>
): PassPriceMeta {
  const lookups = lookupsOf(rows);
  let next: ReturnType<typeof nextPriceMeta>;
  try {
    next = nextPriceMeta(covered, lookups.entries());
  } catch (err) {
    logger.debug('[copilot-cli-otlp] price_meta skipped: price file unavailable', err);
    return { covered: [...(covered ?? [])], summaryMeta: null };
  }
  const first = rows.find((row) => row['type'] === USAGE_REQUEST_EVENT_TYPE);
  if (next.meta && first) {
    first['price_meta'] = next.meta;
  }
  const models = new Set([...next.covered, ...summaryModels]);
  let summaryMeta: PriceMeta | null = null;
  try {
    summaryMeta = buildPriceMeta([...models].map((model): [string, string | undefined] => [model, lookups.get(model)]));
  } catch (err) {
    logger.debug('[copilot-cli-otlp] summary price_meta skipped: price file unavailable', err);
  }
  return { covered: next.covered, summaryMeta };
}

/**
 * The final summary's meta for the daemon's final pass, and the placement of the rows' meta; null (and
 * nothing attached) unless the final slice has a model the stop pass never covered. `covered` is the
 * session state's `priceMetaModels`. The result lists every covered model plus the slice's, so it is
 * a superset of the stop pass's latest meta (CodeMie keeps the latest valid meta of a session).
 */
export function attachFinalPassPriceMeta(
  rows: Record<string, unknown>[],
  covered: readonly string[],
  summaryModels: Iterable<string>
): PriceMeta | null {
  const known = new Set(covered);
  // The final slice rebuilds every row of the session, most already sent (CodeMie keeps the first stored
  // version of a resent row), so the meta must ride on a row of an uncovered model: that row is new.
  // The covered models' rows stay out of the pass; their rates resolve by the sent name, as in the
  // stop pass.
  const fresh = rows.filter(
    (row) => row['type'] === USAGE_REQUEST_EVENT_TYPE
      && typeof row['model'] === 'string' && row['model'].trim() !== '' && !known.has(row['model'])
  );
  if (fresh.length === 0) return null;
  return attachPassPriceMeta(fresh, covered, summaryModels).summaryMeta;
}
