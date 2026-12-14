/**
 * Attaches `price_meta` to the Claude producer's usage rows and session summaries.
 *
 * The meta is keyed and resolved by the row's `model` (the proxy's backend id when it injected
 * one, else the transcript's `message.model`): that is the id the CLI's own cost report prices
 * by, and `model_raw` is never more specific for Claude, so no separate lookup id is kept and a
 * usage meta and a summary meta over the same models are identical.
 *
 * Best effort: `price_meta` is an add-on, so a price file that cannot be used (a broken install
 * without the bundled LiteLLM copy) leaves the events without it and never drops them.
 */

import { logger } from '@/utils/logger.js';
import { buildPriceMeta, type PriceMeta } from '@/utils/price-meta.js';
import { nextPriceMeta } from '@/utils/price-meta-coverage.js';
import type { OpenUsageRequest, TranscriptParseState } from './parse-state.js';

const USAGE_REQUEST = 'agent.usage.request';
const SESSION_SUMMARY = 'agent.session.summary';

/** Every non-API-error model the session's requests used, as kept in the parse state. */
function sessionModels(state: TranscriptParseState): string[] {
  const models = new Set<string>();
  for (const request of Object.values<OpenUsageRequest>(state.openRequests)) {
    if (!request.isApiError && typeof request.model === 'string' && request.model.trim() !== '') {
      models.add(request.model);
    }
  }
  return [...models];
}

/**
 * Mutates: puts `price_meta` on the first `agent.usage.request` in `events` when the pass
 * introduces a model not in `state.priceMetaModels`. The meta covers every model the session has
 * used so far — `state.priceMetaModels`, the pass's models and the non-API-error models of
 * `state.openRequests` — so a parse state saved before `priceMetaModels` existed (a session resumed
 * after the upgrade) cannot replace the session's meta with one that lacks its older models.
 * Updates `state.priceMetaModels`, but not when the meta cannot be built: nothing was sent, so the
 * next pass tries again.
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
  let next: ReturnType<typeof nextPriceMeta>;
  let meta: PriceMeta | null = null;
  try {
    // The new-model check runs on the saved coverage only; the payload lists the whole session.
    next = nextPriceMeta(state.priceMetaModels, passEntries);
    if (next.meta) {
      const all = new Set([...next.covered, ...sessionModels(state)]);
      meta = buildPriceMeta([...all].sort().map((model): [string, string | undefined] => [model, undefined]));
      next = { meta, covered: [...all].sort() };
    }
  } catch (err) {
    logger.debug('[claude-code-otlp] price_meta skipped: price file unavailable', err);
    return;
  }
  state.priceMetaModels = next.covered;
  if (meta) {
    usage[0]['price_meta'] = meta;
  }
}

/**
 * The meta for a session summary: every non-API-error model the session has used so far. Null
 * when none is priceable or the price file cannot be used.
 */
export function summaryPriceMeta(state: TranscriptParseState): PriceMeta | null {
  const models = new Set<string>([...(state.priceMetaModels ?? []), ...sessionModels(state)]);
  try {
    return buildPriceMeta([...models].map((model): [string, string | undefined] => [model, undefined]));
  } catch (err) {
    logger.debug('[claude-code-otlp] summary price_meta skipped: price file unavailable', err);
    return null;
  }
}

/**
 * Mutates: sets (or removes) `price_meta` on the pass's `agent.session.summary` from the final
 * `state`. Called once the pass has derived everything, so subagent requests derived after the
 * summary was built (deferred subagents settled at Stop/PreCompact, the SessionEnd backstop) are
 * covered too.
 */
export function refreshSummaryPriceMeta(events: Record<string, unknown>[], state: TranscriptParseState): void {
  const summary = events.find((event) => event['type'] === SESSION_SUMMARY);
  if (!summary) {
    return;
  }
  const meta = summaryPriceMeta(state);
  if (meta) {
    summary['price_meta'] = meta;
  } else {
    delete summary['price_meta'];
  }
}
