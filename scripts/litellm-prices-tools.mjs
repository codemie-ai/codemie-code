/**
 * Pure helpers of the bundled LiteLLM price file's maintenance: the update script
 * (scripts/update-litellm-prices.mjs, `npm run prices:update`) and the check script
 * (scripts/check-litellm-prices.mjs, `npm run prices:check`) use them, and so do their tests.
 *
 * Plain JS with no imports beyond litellm-trim.mjs, so both scripts run without a build.
 */

import { isPricedRow } from './litellm-trim.mjs';

/** Fewer entries than this means a truncated or wrong file. */
export const MIN_ENTRIES = 500;

/** A model whose input rate moves by more than this factor (up or down) is a "jump". */
export const JUMP_FACTOR = 10;

/** More jumps than this in one update is a broken upstream, not a price change. */
export const MAX_JUMPS = 5;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/**
 * True only for an object with at least {@link MIN_ENTRIES} entries in which at least one `claude-*`
 * key has a numeric `input_cost_per_token`. Keep in step with `isUsableLiteLlmFile`
 * (src/utils/litellm-rows.ts); litellm-prices-tools.test.ts compares them.
 */
export function isUsableFile(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false;
  const entries = Object.entries(json);
  if (entries.length < MIN_ENTRIES) return false;
  return entries.some(
    ([key, row]) =>
      key.startsWith('claude-') &&
      row !== null &&
      typeof row === 'object' &&
      typeof row.input_cost_per_token === 'number'
  );
}

function inputRate(row) {
  return row && typeof row === 'object' && typeof row.input_cost_per_token === 'number' && row.input_cost_per_token > 0
    ? row.input_cost_per_token
    : undefined;
}

/**
 * The models whose input rate moved by more than {@link JUMP_FACTOR} (either way) from `previous` to
 * `next`. A model missing on one side, or without a positive input rate, is not a jump.
 *
 * @param {Record<string, unknown>} next
 * @param {Record<string, unknown>} previous
 * @returns {Array<{ key: string, from: number, to: number }>}
 */
export function findPriceJumps(next, previous) {
  const jumps = [];
  for (const [key, row] of Object.entries(next)) {
    const to = inputRate(row);
    const from = inputRate(Object.hasOwn(previous, key) ? previous[key] : undefined);
    if (to === undefined || from === undefined) continue;
    const ratio = to / from;
    if (ratio > JUMP_FACTOR || ratio < 1 / JUMP_FACTOR) jumps.push({ key, from, to });
  }
  return jumps;
}

const RATE_FIELDS = [
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
  'cache_creation_input_token_cost_above_1hr',
];

/**
 * What an update changes: the keys added, the keys removed and the keys whose rates changed (any of
 * the five rates), plus the {@link findPriceJumps}.
 *
 * @param {Record<string, unknown>} previous
 * @param {Record<string, unknown>} next
 */
export function summarizeUpdate(previous, next) {
  const added = Object.keys(next).filter((key) => !Object.hasOwn(previous, key));
  const removed = Object.keys(previous).filter((key) => !Object.hasOwn(next, key));
  const changed = Object.keys(next).filter(
    (key) =>
      Object.hasOwn(previous, key) &&
      RATE_FIELDS.some((field) => previous[key]?.[field] !== next[key]?.[field])
  );
  return { added, removed, changed, jumps: findPriceJumps(next, previous) };
}

/** Whole days from `sourceDate` to `today` (both `YYYY-MM-DD`); negative when `sourceDate` is later. */
export function ageInDays(sourceDate, today) {
  return Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${sourceDate}T00:00:00Z`)) / DAY_MS);
}

/**
 * The problems of a bundled price file; an empty list means it is fine to ship.
 *
 * @param {{ rows: unknown, sourceDate: unknown, today: string, maxAgeDays?: number }} input
 * @returns {string[]}
 */
export function checkBundledPrices({ rows, sourceDate, today, maxAgeDays }) {
  const problems = [];

  const dateOk = typeof sourceDate === 'string' && DAY_RE.test(sourceDate) && !Number.isNaN(Date.parse(sourceDate));
  if (!dateOk) {
    problems.push('model_prices.source.json has no valid source_date (YYYY-MM-DD)');
  } else if (ageInDays(sourceDate, today) < 0) {
    problems.push(`source_date ${sourceDate} is in the future`);
  } else if (maxAgeDays !== undefined && ageInDays(sourceDate, today) > maxAgeDays) {
    problems.push(
      `the bundled prices are from ${sourceDate}, ${ageInDays(sourceDate, today)} days old (the limit is ${maxAgeDays}): run \`npm run prices:update\``
    );
  }

  if (!isUsableFile(rows)) {
    problems.push(`model_prices.json is not usable (needs >= ${MIN_ENTRIES} entries and a priced claude-* key)`);
  } else {
    const unpriced = Object.entries(rows)
      .filter(([, row]) => !isPricedRow(row))
      .map(([key]) => key);
    if (unpriced.length > 0) {
      problems.push(
        `${unpriced.length} rows are not priced rows (run \`npm run prices:update\`): ${unpriced.slice(0, 5).join(', ')}${unpriced.length > 5 ? ', …' : ''}`
      );
    }
  }

  return problems;
}

const BUNDLED_DIR = 'src/utils/litellm';

/**
 * The bundled price file and its sidecar as they are in git revision `ref` (a tag, a commit), not in
 * the checkout: a release workflow publishes what its tag holds, whatever main has moved on to.
 * `run(args)` returns the stdout of `git <args>`; it throws when the revision or a file is missing.
 *
 * @param {string} ref
 * @param {(args: string[]) => string} run
 * @returns {{ rows: unknown, sourceDate: unknown }}
 */
export function readBundledAtRef(ref, run) {
  try {
    const rows = JSON.parse(run(['show', `${ref}:${BUNDLED_DIR}/model_prices.json`]));
    const sidecar = JSON.parse(run(['show', `${ref}:${BUNDLED_DIR}/model_prices.source.json`]));
    return { rows, sourceDate: sidecar?.source_date };
  } catch (error) {
    throw new Error(`git cannot show the price files: ${error.message.split('\n')[0]}`);
  }
}
