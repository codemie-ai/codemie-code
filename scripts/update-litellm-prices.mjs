#!/usr/bin/env node

/**
 * Refreshes the bundled LiteLLM price file (src/utils/litellm/model_prices.json, verbatim) and its
 * sidecar (model_prices.source.json: source_date + url). Run via `npm run prices:update`.
 *
 * The download is validated with the same usable rule as src/utils/litellm-prices.ts
 * (isUsableLiteLlmFile) before anything is overwritten: >= 500 entries and at least one claude-*
 * key with a numeric input_cost_per_token.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_SOURCE =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MIN_ENTRIES = 500;

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(rootDir, 'src/utils/litellm');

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
if (!isUsable(parsed)) {
  throw new Error(
    `Downloaded LiteLLM price file is not usable (needs >= ${MIN_ENTRIES} entries and a priced claude-* key)`
  );
}

const sourceDate = new Date().toISOString().slice(0, 10);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'model_prices.json'), body, 'utf-8');
writeFileSync(
  join(outDir, 'model_prices.source.json'),
  JSON.stringify({ source_date: sourceDate, url: URL_SOURCE }, null, 2) + '\n',
  'utf-8'
);

console.log(
  `Updated LiteLLM prices: ${Object.keys(parsed).length} entries, source_date ${sourceDate}`
);
