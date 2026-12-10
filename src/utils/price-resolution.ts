/**
 * Model-id → pricing-table-key resolution, shared by every consumer that prices a model id:
 * src/utils/pricing.ts (the analytics report's resolvePrice()) and the standalone Claude
 * statusline (src/agents/plugins/claude/plugin/statusline.ts, bundled into one self-contained file
 * by scripts/bundle-statusline.mjs). Keeping one copy is what stops the live statusline cost and
 * the analytics report from disagreeing on the same transcript.
 *
 * Deliberately free of I/O and of any import beyond model-normalizer.ts (itself dependency-free),
 * so the statusline bundle stays small and never drags in fs/config/keytar-bearing modules. It
 * knows nothing about the shape of a price row — callers pass a key lookup over their own table.
 */

import { normalizeModelName } from './model-normalizer.js';

/**
 * A trailing snapshot/version suffix stripped once during lookup (never during canonicalization):
 * an 8-digit date (`-20260205`), a dashed date (`-2026-02-05`), or the `-latest`/`-preview` tags.
 * Applied at most once, so a key that is itself dated (`gpt-4o-2024-05-13`) is tried as an exact
 * match first and never has a second suffix stripped from it.
 */
const SNAPSHOT_SUFFIX_PATTERN = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview)$/;

/**
 * A trailing Bedrock model-version suffix (`:0`, `:1`, ...) as emitted in ids such as
 * `us.anthropic.claude-opus-4-6-v1:0`. LiteLLM keys some regional rows without it
 * (`us.anthropic.claude-opus-4-6-v1`), so it is stripped once as a lookup fallback only.
 */
const BEDROCK_VERSION_SUFFIX_PATTERN = /:\d+$/;

/**
 * A trailing Bedrock model revision with its optional version suffix (`-v1:0`, `-v1`) on an
 * Anthropic Bedrock id (folded: `us-anthropic-claude-opus-4-7-v1:0`), the form the Bedrock provider
 * emits (`toBedrockModelId`). LiteLLM keys some regional rows without it (`us.anthropic.claude-opus-4-7`),
 * so it is stripped as a later lookup fallback, region kept. Limited to Anthropic ids: another
 * vendor's `-v1` can be part of the model name.
 */
const BEDROCK_REVISION_SUFFIX_PATTERN = /-v\d+(?::\d+)?$/;
const ANTHROPIC_BEDROCK_KEY_PATTERN = /(?:^|[-/])anthropic-/;

/**
 * A literal AWS region directly before an Anthropic Bedrock model in a folded id, with any provider
 * path before it: `us-east-1-anthropic-…` (from `bedrock/us-east-1.anthropic.…`) or
 * `us-east-1/anthropic-…` (LiteLLM's route form `bedrock/us-east-1/anthropic.…`). LiteLLM prices
 * Bedrock's regional rate under geography keys (`us.anthropic.…`, `eu.…`, `jp.…`) and keys only a few
 * literal regions, so such an id would otherwise fall to the global row and lose the regional rate.
 * Groups: area (every AWS area code, `us-gov` tried before `us`), zone, number, and the model from
 * `anthropic-` on.
 */
const BEDROCK_AWS_REGION_KEY_PATTERN =
  /^(?:.*\/)?(us-gov|us|eu|ap|ca|sa|me|af|il|mx)-([a-z]+)-(\d+)[-/](anthropic-.+)$/;

/**
 * A commercial Bedrock geography prefix before an Anthropic model in a folded id, with any provider
 * path before it: `apac-anthropic-…` (from `apac.anthropic.…`) or `bedrock/converse/jp-anthropic-…`.
 * Groups: geography and the model from `anthropic-` on. `us` (the standard rate itself), `global`
 * (the global rate) and `us-gov` (a dearer rate of its own) are not listed: they have no fallback.
 */
const BEDROCK_GEOGRAPHY_KEY_PATTERN = /^(?:.*\/)?(apac|jp|au|in|ca|eu)-(anthropic-.+)$/;

/**
 * The geography whose row is read as a model's standard regional rate when the region's own
 * geography has no row for it (`ca.` lists only some models). Anthropic bills every regional Bedrock
 * endpoint of a model at the same premium over global, and LiteLLM's commercial geography rows of a
 * model carry that one rate, so the `us.` row prices `ca-central-1` too. GovCloud is not given it:
 * `us-gov.` rows carry a dearer rate of their own.
 */
const STANDARD_REGIONAL_GEOGRAPHY = 'us';

/**
 * Matches a Claude id given in version-first order — `claude-<ver>-<family>[<rest>]`, where `ver`
 * is one or more dash-separated numeric segments and `family` is `opus`/`sonnet`/`haiku` — so it
 * can be reordered to the family-first form (`claude-<family>-<ver>[<rest>]`) the pricing table
 * keys newer Claude generations under (e.g. `claude-sonnet-4-5`, `claude-opus-4-8`; see the
 * LiteLLM price file's own rows). Never applied to a key that is already family-first, since that
 * doesn't match this pattern in the first place.
 */
const CLAUDE_VERSION_FIRST_PATTERN = /^claude-(\d+(?:-\d+)*)-(opus|sonnet|haiku)(-.+)?$/;

/** How an observed model id was matched to a table key. */
export type PriceMatch = 'exact' | 'snapshot' | 'reordered';

/** A table key an observed id resolved to, the value found under it, and how it matched. */
export interface PriceKeyHit<T> {
  key: string;
  match: PriceMatch;
  value: T;
}

/**
 * The table-key form of a raw pricing-data key: lowercased, dots turned to dashes, so `GLM-4.7`
 * and `glm-4-7` land on the same entry. Both sides of a lookup must be folded the same way —
 * observed ids go through {@link canonicalizeModelId}, which ends in this same folding.
 */
export function priceTableKey(rawKey: string): string {
  return rawKey.toLowerCase().replace(/\./g, '-');
}

/**
 * Canonicalizes an observed model id into the form used as a pricing-table key. Extends
 * {@link normalizeModelName} (which strips Bedrock/Kimi/vendor-path prefixes) with:
 *   1. Lowercasing, dots turned to dashes, and `@` turned to `-` (so Vertex's `claude-x@20260205`
 *      folds to the same shape as a dated id).
 *   2. Stripping a trailing `-vertex` suffix.
 * Used by the pricing resolver, the statusline and cost reconciliation, so every consumer treats
 * the same observed id the same way.
 */
export function canonicalizeModelId(model: string): string {
  return priceTableKey(normalizeModelName(model))
    .replace(/@/g, '-')
    .replace(/-vertex$/, '');
}

/**
 * Reorders a version-first Claude id (`claude-4-5-sonnet`) to the family-first form
 * (`claude-sonnet-4-5`) the table keys such rows under, preserving any trailing suffix (a
 * snapshot date, `-latest`, ...). Returns null when `id` isn't in that shape.
 */
function reorderClaudeVersionFamily(id: string): string | null {
  const match = id.match(CLAUDE_VERSION_FIRST_PATTERN);
  if (!match) {
    return null;
  }
  const [, version, family, rest = ''] = match;
  return `claude-${family}-${version}${rest}`;
}

/** `key` with one trailing snapshot suffix stripped, or null when it carries none. */
function withoutSnapshot(key: string): string | null {
  const stripped = key.replace(SNAPSHOT_SUFFIX_PATTERN, '');
  return stripped === key ? null : stripped;
}

/**
 * `key`'s suffix-less forms, most specific first: one trailing Bedrock version suffix (`:0`)
 * stripped, then, for an Anthropic Bedrock id, the whole revision (`-v1:0` or `-v1`) stripped.
 * Empty when it carries neither.
 */
function withoutBedrockVersion(key: string): string[] {
  const forms: string[] = [];
  const withoutVersion = key.replace(BEDROCK_VERSION_SUFFIX_PATTERN, '');
  if (withoutVersion !== key) forms.push(withoutVersion);
  if (ANTHROPIC_BEDROCK_KEY_PATTERN.test(key)) {
    const withoutRevision = key.replace(BEDROCK_REVISION_SUFFIX_PATTERN, '');
    if (withoutRevision !== key && !forms.includes(withoutRevision)) forms.push(withoutRevision);
  }
  return forms;
}

/**
 * The LiteLLM geography prefixes of an AWS region's Bedrock rows, most specific first: Tokyo and
 * Osaka are `jp`, Sydney and Melbourne `au`, the India regions `in`, and every Asia Pacific region
 * falls back to `apac`; a US, US GovCloud, EU or Canada region maps to its own area. Every
 * commercial region then falls back to {@link STANDARD_REGIONAL_GEOGRAPHY}, so a region without a
 * row of its own (South America, Middle East, Africa, Israel, Mexico, or a model `ca.` does not list)
 * keeps the regional rate. GovCloud has no fallback.
 */
function bedrockGeographies(area: string, zone: string, number: string): string[] {
  if (area === 'us-gov') return ['us-gov'];
  const own = ownGeographies(area, zone, Number(number));
  return own.includes(STANDARD_REGIONAL_GEOGRAPHY) ? own : [...own, STANDARD_REGIONAL_GEOGRAPHY];
}

/** The geographies LiteLLM keys a commercial region's own rows under; empty when it has none. */
function ownGeographies(area: string, zone: string, n: number): string[] {
  if (area === 'us' || area === 'eu' || area === 'ca') return [area];
  if (area !== 'ap') return [];
  if (zone === 'northeast' && (n === 1 || n === 3)) return ['jp', 'apac'];
  if (zone === 'southeast' && (n === 2 || n === 4)) return ['au', 'apac'];
  if (zone === 'south') return ['in', 'apac'];
  return ['apac'];
}

/** `key` followed by its suffix-less forms ({@link withoutBedrockVersion}). */
function withSuffixlessForms(key: string): string[] {
  return [key, ...withoutBedrockVersion(key)];
}

/**
 * The regional rows tried for a folded Anthropic Bedrock id, most specific first; empty for any other id.
 *   - Behind a literal AWS region ({@link BEDROCK_AWS_REGION_KEY_PATTERN}): LiteLLM's own row for
 *     that region, keyed in its route form `bedrock/<region>/anthropic.…` (so the dot form
 *     `bedrock/us-gov-west-1.anthropic.…` reaches it too), then the geography rows of the region
 *     ({@link bedrockGeographies}).
 *   - Behind a commercial geography with no row of its own for the model
 *     ({@link BEDROCK_GEOGRAPHY_KEY_PATTERN}): the geography's row, then the
 *     {@link STANDARD_REGIONAL_GEOGRAPHY} row, so `apac.anthropic.claude-opus-4-6-v1:0` is priced at
 *     the regional rate like the literal `ap-southeast-1` region is.
 * Each key is followed by its suffix-less forms.
 */
function regionalGeographyKeys(key: string): string[] {
  const region = BEDROCK_AWS_REGION_KEY_PATTERN.exec(key);
  if (region) {
    const [, area, zone, number, model] = region;
    const keys = withSuffixlessForms(`bedrock/${area}-${zone}-${number}/${model}`);
    for (const geography of bedrockGeographies(area, zone, number)) {
      keys.push(...withSuffixlessForms(`${geography}-${model}`));
    }
    return keys;
  }
  const geography = BEDROCK_GEOGRAPHY_KEY_PATTERN.exec(key);
  if (geography) {
    const [, own, model] = geography;
    return [...withSuffixlessForms(`${own}-${model}`), ...withSuffixlessForms(`${STANDARD_REGIONAL_GEOGRAPHY}-${model}`)];
  }
  return [];
}

/**
 * The ordered table keys tried for an observed id:
 *   0. The raw id itself, only folded to table-key form ({@link priceTableKey}: lowercase, dots to
 *      dashes) with no prefix stripping — so a Bedrock/Vertex id such as `us.anthropic.…` or
 *      `bedrock/…` hits its own row (LiteLLM prices regional endpoints under their own keys).
 *   0a. The raw id with a trailing Bedrock version suffix (`:0`) removed, region kept — so
 *      `us.anthropic.claude-opus-4-6-v1:0` hits LiteLLM's regional row `us.anthropic.claude-opus-4-6-v1`
 *      (keyed without the suffix) instead of falling to the global base row. Then, for an Anthropic
 *      Bedrock id, the whole revision (`-v1:0`) removed, so `us.anthropic.claude-opus-4-7-v1:0` (the
 *      form the Bedrock provider emits) hits the regional row `us.anthropic.claude-opus-4-7`. Tried
 *      after the raw id, so a row that really carries the suffix still wins.
 *   0r. For an Anthropic Bedrock id behind a literal AWS region (`bedrock/us-east-1.anthropic.…`,
 *      `bedrock/eu-west-1/anthropic.…`), LiteLLM's row for the literal region in its route form
 *      (`bedrock/us-gov-west-1/anthropic.…`, so the dot form reaches it too), then the geography row
 *      of that region (`us.anthropic.…`, `eu.…`, `jp.…`); for one behind a commercial geography
 *      (`apac.anthropic.…`), its own row, then the `us.` row ({@link regionalGeographyKeys}). So it
 *      keeps the regional rate even where its region or geography has no row for the model. Tried
 *      after the raw id and before 0b, whose unprefixed `anthropic.…` would hit the global row.
 *   0b. The raw id after its last `/`, folded the same way — so a provider-prefixed regional id
 *      such as `bedrock/converse/eu.anthropic.…` hits LiteLLM's unprefixed geo row
 *      (`eu.anthropic.…`) and keeps its regional rate instead of falling to the global row. Its
 *      own suffix-less form follows it, for the same reason as 0a.
 * Then, against its {@link canonicalizeModelId} form:
 *   1. Exact match — keeps distinct dated rows (e.g. `gpt-4o-2024-05-13`) authoritative.
 *   2. Exact match after stripping one trailing snapshot suffix — e.g. `claude-opus-4-6-20260205`
 *      resolves to the `claude-opus-4-6` row.
 *   3. A version-first Claude id (`claude-4-5-sonnet`) reordered to the table's family-first form
 *      (`claude-sonnet-4-5`), tried exact and then with a trailing snapshot suffix stripped — only
 *      once steps 1-2 have already failed on the as-is id. That ordering is what keeps every
 *      pre-existing version-first key (`claude-3-5-sonnet`, `claude-3-7-sonnet-20250219`, ...)
 *      resolving unchanged: those rows match as-is at step 1 and this fallback is never reached.
 * There is no segment/family match and no same-tier fallback.
 */
function priceKeyCandidates(model: string): Array<{ key: string; match: PriceMatch }> {
  const canonical = canonicalizeModelId(model);
  const raw = priceTableKey(model);
  const candidates: Array<{ key: string; match: PriceMatch }> = [{ key: raw, match: 'exact' }];
  const rawWithoutVersion = withoutBedrockVersion(raw);
  for (const key of rawWithoutVersion) {
    candidates.push({ key, match: 'exact' });
  }
  for (const key of regionalGeographyKeys(raw)) {
    candidates.push({ key, match: 'exact' });
  }
  const unprefixed = raw.slice(raw.lastIndexOf('/') + 1);
  if (unprefixed !== raw && unprefixed !== canonical) {
    candidates.push({ key: unprefixed, match: 'exact' });
    for (const key of withoutBedrockVersion(unprefixed)) {
      if (!rawWithoutVersion.includes(key)) candidates.push({ key, match: 'exact' });
    }
  }
  if (canonical !== raw) {
    candidates.push({ key: canonical, match: 'exact' });
  }
  const snapshot = withoutSnapshot(canonical);
  if (snapshot) {
    candidates.push({ key: snapshot, match: 'snapshot' });
  }
  const reordered = reorderClaudeVersionFamily(canonical);
  if (reordered) {
    candidates.push({ key: reordered, match: 'reordered' });
    const reorderedSnapshot = withoutSnapshot(reordered);
    if (reorderedSnapshot) {
      candidates.push({ key: reorderedSnapshot, match: 'reordered' });
    }
  }
  return candidates;
}

/**
 * Resolves an observed model id against a pricing table through `lookup`, trying the keys of
 * {@link priceKeyCandidates} in order and returning the first hit. Returns null when nothing
 * matches — the model is unpriced, never a guessed price.
 */
export function resolvePriceKey<T>(model: string, lookup: (key: string) => T | undefined): PriceKeyHit<T> | null {
  for (const { key, match } of priceKeyCandidates(model)) {
    const value = key ? lookup(key) : undefined;
    if (value !== undefined) {
      return { key, match, value };
    }
  }
  return null;
}
