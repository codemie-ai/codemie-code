#!/usr/bin/env node

/**
 * Refreshes the bundled LiteLLM price file (src/utils/litellm/model_prices.json) and its sidecar
 * (model_prices.source.json: source_date + url). Run via `npm run prices:update`.
 *
 * The download is validated with the same usable rule as src/utils/litellm-prices.ts
 * (isUsableLiteLlmFile) before anything is overwritten: >= 500 entries and at least one claude-*
 * key with a numeric input_cost_per_token. It is then trimmed (scripts/litellm-trim.mjs) to the rows
 * and price fields the CLI reads, which keeps every price the same and the file a fraction of the
 * upstream ~5 MB that every hook process would otherwise parse.
 *
 * `--trim-only` re-trims the current bundled file in place without downloading; the sidecar (the
 * date the prices were taken) is left as it is.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trimLiteLlmPrices } from './litellm-trim.mjs';

const URL_SOURCE =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MIN_ENTRIES = 500;

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(rootDir, 'src/utils/litellm');
const pricesFile = join(outDir, 'model_prices.json');

function isUsable(json) {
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

function assertUsable(json, what) {
  if (!isUsable(json)) {
    throw new Error(
      `${what} is not usable (needs >= ${MIN_ENTRIES} entries and a priced claude-* key)`
    );
  }
}

/** Trims `rows`, checks the result is still usable and writes it; returns the trimmed row count. */
function writeTrimmed(rows) {
  const trimmed = trimLiteLlmPrices(rows);
  assertUsable(trimmed, 'Trimmed LiteLLM price file');
  mkdirSync(outDir, { recursive: true });
  // One row per line: compact, and an upstream price change is still a one-line diff.
  const lines = Object.entries(trimmed).map(([key, row]) => `${JSON.stringify(key)}:${JSON.stringify(row)}`);
  writeFileSync(pricesFile, `{\n${lines.join(',\n')}\n}\n`, 'utf-8');
  return Object.keys(trimmed).length;
}

if (process.argv.includes('--trim-only')) {
  const rows = JSON.parse(readFileSync(pricesFile, 'utf-8'));
  assertUsable(rows, 'Bundled LiteLLM price file');
  const kept = writeTrimmed(rows);
  console.log(`Trimmed bundled LiteLLM prices: ${Object.keys(rows).length} -> ${kept} entries`);
} else {
  const response = await fetch(URL_SOURCE);
  if (!response.ok) {
    throw new Error(`Fetching ${URL_SOURCE} failed: HTTP ${response.status}`);
  }
  const body = await response.text();

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`Downloaded LiteLLM price file is not valid JSON: ${error.message}`);
  }
  assertUsable(parsed, 'Downloaded LiteLLM price file');

  const sourceDate = new Date().toISOString().slice(0, 10);
  const kept = writeTrimmed(parsed);
  writeFileSync(
    join(outDir, 'model_prices.source.json'),
    JSON.stringify({ source_date: sourceDate, url: URL_SOURCE }, null, 2) + '\n',
    'utf-8'
  );

  console.log(
    `Updated LiteLLM prices: ${Object.keys(parsed).length} entries (${kept} kept), source_date ${sourceDate}`
  );
}
