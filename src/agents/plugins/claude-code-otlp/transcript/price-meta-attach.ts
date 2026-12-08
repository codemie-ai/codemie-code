/**
 * Attaches `price_meta` to the Claude producer's usage rows and session summaries.
 *
 * The meta is keyed and resolved by the row's `model` (the proxy's backend id when it injected
 * one, else the transcript's `message.model`): that is the id the CLI's own cost report prices
 * by, and `model_raw` is never more specific for Claude, so no separate lookup id is kept and a
 * usage meta and a summary meta over the same models are identical.
 */

import { buildPriceMeta, type PriceMeta } from '@/utils/price-meta.js';
import { nextPriceMeta } from '@/utils/price-meta-coverage.js';
import type { OpenUsageRequest, TranscriptParseState } from './parse-state.js';

const USAGE_REQUEST = 'agent.usage.request';

/**
 * Mutates: puts `price_meta` on the first `agent.usage.request` in `events` when the pass
 * introduces a model not in `state.priceMetaModels`; the meta covers the union of
 * `state.priceMetaModels` and the pass's models. Updates `state.priceMetaModels`.
 */
export function attachPriceMetaToUsage(events: Record<string, unknown>[], state: TranscriptParseState): void {
  const usage = events.filter((event) => event['type'] === USAGE_REQUEST);
  if (usage.length === 0) {
    return;
  }
  const passEntries = usage
    .map((event) => event['model'])
    .filter((model): model is string => typeof model === 'string')
    .map((model): [string, string | undefined] => [model, undefined]);
  const { meta, covered } = nextPriceMeta(state.priceMetaModels, passEntries);
  state.priceMetaModels = covered;
  if (meta) {
    usage[0]['price_meta'] = meta;
  }
}

/** The meta for a session summary: every non-API-error model the session has used so far. */
export function summaryPriceMeta(state: TranscriptParseState): PriceMeta | null {
  const models = new Set<string>(state.priceMetaModels ?? []);
  for (const request of Object.values<OpenUsageRequest>(state.openRequests)) {
    if (!request.isApiError) {
      models.add(request.model);
    }
  }
  return buildPriceMeta([...models].map((model): [string, string | undefined] => [model, undefined]));
}
