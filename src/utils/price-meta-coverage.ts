import { buildPriceMeta, type PriceMeta } from './price-meta.js';

/**
 * The one rule for when a producer sends `price_meta` on a usage row, shared by every agent.
 *
 * CodeMie keeps only the latest meta of a session, so a meta must list every model the session
 * has used so far, not only the new ones. It is sent only when a pass introduces a model not yet
 * covered (normally the session's first request).
 *
 * `covered` is the models already seen; `passEntries` are this pass's `[sentModel, lookupId]`
 * pairs. `meta` is non-null only when the pass brings a model not in `covered`: it is then built
 * over the union, with earlier models resolved by their sent name. The returned `covered` is the
 * sorted union of every model seen, priceable or not, so an unpriceable model does not cause a
 * re-send on every pass.
 */
export function nextPriceMeta(
  covered: readonly string[] | undefined,
  passEntries: Iterable<[string, string | undefined]>
): { meta: PriceMeta | null; covered: string[] } {
  const known = new Set(covered ?? []);
  const lookups = new Map<string, string | undefined>();
  for (const [model, lookupId] of passEntries) {
    if (model.trim() !== '' && !lookups.has(model)) {
      lookups.set(model, lookupId);
    }
  }
  const introduced = [...lookups.keys()].some((model) => !known.has(model));
  const union = new Set([...known, ...lookups.keys()]);
  const nextCovered = [...union].sort();
  if (!introduced) {
    return { meta: null, covered: nextCovered };
  }
  const entries: Array<[string, string | undefined]> = nextCovered.map((model) => [model, lookups.get(model)]);
  return { meta: buildPriceMeta(entries), covered: nextCovered };
}
