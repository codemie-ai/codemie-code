// Session cost for the CodeMie statusline (statusline.ts): prices the session's transcripts with the
// LiteLLM price file and caches the total. Bundled into the same standalone artifact as
// statusline.ts by scripts/bundle-statusline.mjs, so it must stay free of the logger, config and
// keychain modules (see the note on imports in statusline.ts).
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { parseRoutingHeaders } from '@/utils/routing-headers.mjs';
import { parseBackendModelName, applyBedrockRegionalPremium } from '@/utils/bedrock-pricing.mjs';
// Model-id → rate-card-key resolution is the same module src/utils/pricing.ts's resolvePrice() uses,
// so the live statusline cost and the analytics report cannot price one id differently.
import { priceTableKey, resolvePriceKey } from '@/utils/price-resolution.js';
// One cost formula in the CLI: the statusline prices a turn with the analytics report's own
// calculator, and picks/converts the LiteLLM price file with the same pure helpers the report's
// loader uses (litellm-rows.ts is logger-free, so it bundles).
import { costBreakdown } from '@/utils/cost-calculator.js';
import {
  CODEMIE_PRICES,
  foldPriceKeys,
  rawPricesFromLiteLlm,
  unpackLiteLlmRows,
  type LiteLlmRow,
  type PackedLiteLlmRow,
} from '@/utils/litellm-rows.js';

const HOME = process.env.CODEMIE_HOME || path.join(os.homedir(), '.codemie');

// --- Session cost ---
//
// Claude Code's stdin JSON carries `cost.total_cost_usd`, priced against the model the session
// was *started* with. Behind a router alias (`claude-smart-router`) that id has no rate card
// upstream at all, so Claude Code falls back to a guess — measured $3.2558 against a real
// $0.3959 on a mixed haiku/sonnet session, 8x over. Price the transcript ourselves instead,
// attributing every message to whichever model actually answered it.
//
// Two things a naive sum gets wrong:
//   1. Claude Code appends a transcript line per streaming update, so one assistant message can
//      appear several times carrying identical usage. Dedupe by `message.id` or it multi-counts.
//   2. Cache-creation tokens arrive either as a flat `cache_creation_input_tokens` or, when the
//      upstream populates it, split into 5m/1h buckets that bill at different rates. Prefer the
//      split when it is non-zero, since 1h writes cost more than the flat rate assumes.
//
// Prices come from the same LiteLLM price file the analytics report and `price_meta` use: the copy
// bundled with the package, inlined into this bundle at build time by scripts/bundle-statusline.mjs
// (every priced row, not only Claude's; CodeMie's own rows come from CODEMIE_PRICES). Nothing is
// downloaded. Run unbundled (unit tests, ts sources) there is no inlined card and callers inject
// `readPrices`.

// Replaced by esbuild `define` with `{ sourceDate, rows }` (rows packed by packLiteLlmRows());
// absent outside the bundle.
declare const __CODEMIE_FALLBACK_PRICES__: string | undefined;
// Replaced by esbuild `define` with the date of that file (a string); absent outside the bundle. It
// lets the cost-cache key be built without parsing the card.
declare const __CODEMIE_PRICE_SIGNATURE__: string | undefined;

const COST_CACHE_FILE = path.join(HOME, 'statusline-cost-cache.json');
// Bump when the cached shape or the cost formula changes, to discard pre-upgrade entries.
// 3: the shared Formula (no 1.6x 1h fallback; missing cache rates charged at input).
// 4: the rate card holds every priced model, not only Claude's; a non-Claude turn cached as unpriced
//    (an estimate) must be priced again.
// 5: a turn priced through a fallback rate (partial) is an estimate.
// 6: a turn priced from an estimated row (a bare-name alias whose provider rows disagree) is an
//    estimate, and such an alias takes the provider row with the most rates.
// 7: such an alias takes the price most provider rows share, then the most non-zero rates, with
//    rows grouped by table key (litellm-rows.ts consensusKey()).
// 8: a bare name takes the model vendor's own row first (litellm-rows.ts vendorRowKey()), exact.
const COST_CACHE_SCHEMA = 8;

/** The card inlined into the bundle: the bundled LiteLLM file's date and its packed priced rows. */
export interface FallbackPrices {
  sourceDate: string;
  rows: Record<string, PackedLiteLlmRow>;
}

/** Where the statusline reads prices from; defaults to the deployed bundle's own. */
export interface PriceSourceOptions {
  /** The inlined card; undefined outside the bundle. */
  fallback?: FallbackPrices;
}

// The inlined card is parsed at most once per process: it is parsed only when the rate card is built
// (a cost-cache miss), never to build the cache key.
let embeddedMemo: FallbackPrices | undefined;

function embeddedFallback(): FallbackPrices | undefined {
  if (typeof __CODEMIE_FALLBACK_PRICES__ === 'undefined') return undefined;
  embeddedMemo ??= JSON.parse(__CODEMIE_FALLBACK_PRICES__) as FallbackPrices;
  return embeddedMemo;
}

function priceSource(opts: PriceSourceOptions): FallbackPrices | undefined {
  return 'fallback' in opts ? opts.fallback : embeddedFallback();
}

/**
 * Identity of the transcript set as it is on disk right now: path, size and mtime of each file.
 * Any append, truncation or new subagent file changes it, so a matching signature means the parsed
 * total cannot have changed — which is what makes the cached total safe to reuse.
 */
async function sourceSignature(paths, stat) {
  const parts: string[] = [];
  for (const p of paths) {
    try {
      const { size, mtimeMs } = await stat(p);
      parts.push(`${p}:${size}:${mtimeMs}`);
    } catch {
      parts.push(`${p}:absent`); // absence is itself part of the identity
    }
  }
  return parts.join('|');
}

const perMillion = (rate: number | undefined): number | undefined => (rate === undefined ? undefined : rate * 1_000_000);

/**
 * The statusline's rate card from LiteLLM rows, built like the report's table (pricing.ts): the
 * same row filter and bare-key aliases (rawPricesFromLiteLlm()), CODEMIE_PRICES merged over them,
 * keys folded with the same keep-canonical conflict policy (foldPriceKeys()); rates per 1,000,000
 * tokens.
 */
export function rateCardFromLiteLlm(rows: Record<string, LiteLlmRow>) {
  const card: Record<string, { input?: number; output?: number; cacheRead?: number; cacheCreation?: number; cacheWrite1h?: number; estimated?: boolean }> = {};
  for (const [key, raw] of Object.entries(foldPriceKeys({ ...rawPricesFromLiteLlm(rows), ...CODEMIE_PRICES }))) {
    card[key] = {
      input: perMillion(raw.input),
      output: perMillion(raw.output),
      cacheRead: perMillion(raw.cache_read),
      cacheCreation: perMillion(raw.cache_write),
      cacheWrite1h: perMillion(raw.cache_write_1h),
      // Kept so a turn priced from an estimated row shows the estimate marker, as the report lists it.
      ...(raw.estimated && { estimated: true }),
    };
  }
  return card;
}

/**
 * The statusline's rate card, built from the card inlined into the bundle. Throws when there is none
 * (an unbundled run), which leaves the caller on Claude Code's own figure.
 */
export function readStatuslinePrices(opts: PriceSourceOptions = {}): ReturnType<typeof rateCardFromLiteLlm> {
  const fallback = priceSource(opts);
  if (!fallback) throw new Error('no embedded rate card');
  return rateCardFromLiteLlm(unpackLiteLlmRows(fallback.rows));
}

/**
 * Identity of the price card {@link readStatuslinePrices} builds, without parsing it: the date of the
 * file it was taken from plus a hash of its packed rows (a separate build-time constant in the
 * bundle, so the card itself is not parsed). Part of the cost cache key, so any change of a price,
 * a new release's included, re-prices a cached session.
 */
export function statuslinePriceSignature(opts: PriceSourceOptions = {}): string {
  if ('fallback' in opts) return opts.fallback ? opts.fallback.sourceDate : 'none';
  return typeof __CODEMIE_PRICE_SIGNATURE__ === 'undefined' ? 'none' : __CODEMIE_PRICE_SIGNATURE__;
}

// Both sides of the lookup must be folded the same way: the id through canonicalizeModelId(), the
// table keys through priceTableKey() — exactly as buildPriceTable() folds them for the report —
// otherwise a dotted key (`gemini-3.7-flash`, `glm-4.7`) can never match and prices at $0. The
// deployed card is already built, so keys cannot collide there; a hand-made table whose keys fold
// together with different rates is ambiguous, and that key is left unpriced rather than letting
// whichever row came last win (buildPriceTable() throws instead — the statusline must never throw).
// Built once per table object rather than per message.
const NORMALIZED_TABLES = new WeakMap();

function normalizedTable(table) {
  const cached = NORMALIZED_TABLES.get(table);
  if (cached) return cached;
  const normalized = new Map();
  const ambiguous = new Set();
  for (const [rawKey, rate] of Object.entries(table)) {
    if (rawKey.startsWith('_')) continue; // _meta and similar
    const key = priceTableKey(rawKey);
    if (normalized.has(key) && JSON.stringify(normalized.get(key)) !== JSON.stringify(rate)) ambiguous.add(key);
    normalized.set(key, rate);
  }
  for (const key of ambiguous) normalized.delete(key);
  NORMALIZED_TABLES.set(table, normalized);
  return normalized;
}

/**
 * Resolves a rate from `table` for `modelId` through the shared resolvePriceKey() — the lookup
 * order src/utils/pricing.ts's resolvePrice() uses (exact, one snapshot suffix stripped, then a
 * version-first Claude id reordered) — then applies any Bedrock regional premium. Null when
 * unpriced; there is no family/tier fallback.
 */
export function lookupRate(table, modelId) {
  if (!table || !modelId) return null;
  const rates = normalizedTable(table);
  const hit = resolvePriceKey(modelId, (key) => rates.get(key));
  return hit ? applyBedrockRegionalPremium(hit.value, modelId) : null;
}

/**
 * USD for one assistant turn through the shared cost calculator (cost-calculator.ts), so the
 * statusline and the analytics report apply one formula. Null when the rate prices nothing
 * (no input rate, or every rate 0). `partial` is true when a fallback rate priced tokens that are
 * present (a missing cache rate charged at a neighbouring rate): the figure is then an estimate.
 */
function messageCost(rate, usage): { total: number; partial: boolean } | null {
  const split = usage.cache_creation;
  const write5m = split?.ephemeral_5m_input_tokens ?? 0;
  const write1h = split?.ephemeral_1h_input_tokens ?? 0;
  // Prefer the TTL split when it is non-zero; otherwise the flat field is all 5m writes.
  const cacheCreation = write5m || write1h ? write5m + write1h : (usage.cache_creation_input_tokens ?? 0);
  const tokens = {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheCreation,
    cacheCreation1h: write1h,
    total: 0, // not read by the calculator
  };
  // The deployed card's cache-write field is `cacheCreation`. Accept the raw `cacheWrite` spelling
  // too, so a hand-made rate card still prices cache writes at their own rate.
  const breakdown = costBreakdown(tokens, {
    input: rate.input,
    output: rate.output,
    cacheRead: rate.cacheRead,
    cacheCreation: rate.cacheCreation ?? rate.cacheWrite,
    cacheWrite1h: rate.cacheWrite1h,
  });
  return breakdown.status === 'unpriced' ? null : { total: breakdown.total, partial: breakdown.status === 'partial' };
}

/**
 * Sums the real spend for a session from its transcript. Returns `{ cost, exact }` — `exact` is
 * false when at least one message named a model the rate card has no entry for, was priced
 * through a fallback rate (a used token kind the rate card has no rate for), or was priced from a
 * row flagged estimated, so the caller can
 * mark the figure an estimate rather than presenting a silent undercount. Returns null when there
 * is nothing to price or the rate card is unavailable, leaving the caller on Claude Code's number.
 * Never throws: the statusline must keep rendering even mid-write.
 */
export async function computeSessionCost(transcriptPath, {
  readFile = fs.readFile,
  readDir = fs.readdir,
  writeFile = fs.writeFile,
  stat = fs.stat,
  readPrices = (): unknown => readStatuslinePrices(),
  priceSignature = (): string => statuslinePriceSignature(),
}: {
  readFile?: (p: string, encoding: 'utf8') => Promise<string>;
  readDir?: (p: string) => Promise<string[]>;
  writeFile?: (p: string, data: string, encoding: 'utf8') => Promise<void>;
  stat?: (p: string) => Promise<{ size: number; mtimeMs: number }>;
  readPrices?: () => unknown;
  priceSignature?: () => string;
} = {}) {
  if (!transcriptPath) return null;

  // Subagents bill against the session but are written to their own transcripts, in a sibling
  // directory named for the session: <dir>/<sessionId>/subagents/agent-<id>.jsonl. They never
  // appear in the main transcript — no `isSidechain` rows, nothing — so summing only the main
  // file silently drops every dispatched agent. Measured on one session: $0.79 counted against
  // $3.71 actually spent, 79% of it invisible.
  const subagentDir = path.join(
    path.dirname(transcriptPath),
    path.basename(transcriptPath, '.jsonl'),
    'subagents'
  );
  const sourcePaths = [transcriptPath];
  try {
    for (const name of await readDir(subagentDir)) {
      if (name.endsWith('.jsonl')) sourcePaths.push(path.join(subagentDir, name));
    }
  } catch {
    // No subagents dispatched in this session.
  }

  // Every render would otherwise re-read and re-JSON.parse the whole transcript plus each subagent
  // file, growing without bound with session length — the render path trading the HTTP round trip
  // this statusline dropped for unbounded disk I/O. Key a cached total on each source's size+mtime:
  // a stat per file is cheap next to a full parse, and an unchanged session re-renders for free.
  // Capping how much is read (or how many agent files) was the alternative, but any cap silently
  // undercounts real spend, which is the bug this whole path exists to fix.
  const signature = await sourceSignature(sourcePaths, stat);
  // A newer price file must re-price the session too, not only a transcript change.
  let prices: string;
  try {
    prices = priceSignature();
  } catch {
    prices = 'unknown';
  }
  try {
    const cached = JSON.parse(await readFile(COST_CACHE_FILE, 'utf8'));
    if (
      cached.schema === COST_CACHE_SCHEMA &&
      cached.signature === signature &&
      cached.prices === prices &&
      typeof cached.cost === 'number' &&
      typeof cached.exact === 'boolean'
    ) {
      return { cost: cached.cost, exact: cached.exact };
    }
  } catch {
    // No cache, unreadable, or a stale schema — recompute below.
  }

  // Read the rate card only on a cache miss: building it from the inlined rows is not free.
  // Only a missing rate card leaves us unable to price at all — that is the one case that falls
  // back to Claude Code's figure. An unreadable transcript does NOT: Claude Code writes the file
  // lazily, so a session that has not made a billable call yet has no transcript on disk. Treating
  // that as "cannot price" marked every fresh session `~$0.0000`, implying an estimate where the
  // honest answer is simply zero.
  let table;
  try {
    table = await readPrices();
  } catch {
    return null;
  }

  const sources: string[] = [];
  for (const sourcePath of sourcePaths) {
    try {
      sources.push(await readFile(sourcePath, 'utf8'));
    } catch {
      // The main transcript may not exist yet, and one unreadable agent transcript must not lose
      // the rest of the session's cost.
    }
  }

  const byMessage = new Map();
  let anon = 0;
  for (const raw of sources) {
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line)?.message;
      } catch {
        continue; // a torn final line while Claude Code is mid-write
      }
      if (!message?.usage) continue;
      const id = message.id ?? `anon:${anon++}`;
      // Prefer the raw backend id (x-litellm-model-name, falling back to the routed/response
      // model) over the CodeMie-cleaned routedModel: the clean name is what lookupRate wants for
      // the base price, but pricing ALSO needs the region qualifier the clean name strips — see
      // isBedrockRegionalPremium() below. canonicalizeModelId() inside lookupRate strips the same
      // qualifier for the price lookup itself, so using the raw id here changes nothing about
      // which rate is selected.
      const routing = parseRoutingHeaders(message);
      const model = parseBackendModelName(message) ?? routing?.routedModel ?? message.model ?? '';
      byMessage.set(id, { model, usage: message.usage, classifierCost: routing?.classifierCostUSD ?? 0 });
    }
  }
  // A readable transcript with no priced turns yet is a session that has genuinely spent nothing
  // — report an exact zero. Returning null here would fall back to Claude Code's figure and mark
  // a fresh session `~$0.0000`, implying an estimate where there is simply no spend.
  let cost = 0;
  let exact = true;
  let pricedTurns = 0;
  for (const { model, usage, classifierCost } of byMessage.values()) {
    // The router's classifier hop is billed on top of the generation and reported per turn in a
    // routing header; the analytics report adds it to the session total, so this must too. It counts
    // even when the generation model has no rate card entry.
    cost += classifierCost;
    const rate = lookupRate(table, model);
    const turn = rate ? messageCost(rate, usage) : null;
    if (turn === null) { exact = false; continue; }
    cost += turn.total;
    // A fallback rate priced real tokens, or the row itself is an estimate: the sum is an estimate
    // and is shown with the marker.
    if (turn.partial || rate.estimated) exact = false;
    pricedTurns++;
  }

  // Turns exist but none could be priced (every model is missing from the rate card): the sum is
  // just the classifier hop or zero, and showing `~$0.0000` reads as "free". Hand the caller back
  // to Claude Code's own figure, which main() marks as an estimate. Not cached — a rate card that
  // gains the model later must be picked up on the next render.
  if (pricedTurns === 0 && byMessage.size > 0) return null;

  const result = { cost, exact };
  try {
    await writeFile(COST_CACHE_FILE, JSON.stringify({ schema: COST_CACHE_SCHEMA, signature, prices, ...result }), 'utf8');
  } catch {
    // A cache we cannot write only costs us the next render's parse.
  }
  return result;
}
