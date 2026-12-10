#!/usr/bin/env node

/**
 * Checks that the bundled LiteLLM price file is fit to ship: `npm run prices:check`.
 *
 *   node scripts/check-litellm-prices.mjs [--max-age-days N]
 *
 * Always checks the file itself (a valid source_date that is not in the future, a usable file, every
 * row a priced row). With `--max-age-days N` it also fails when the prices are older than N days; the
 * publish step (`prepublishOnly`) uses 14, so a release cannot go out with forgotten prices.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBundledPrices, ageInDays } from './litellm-prices-tools.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/utils/litellm');

function maxAgeDays() {
  const index = process.argv.indexOf('--max-age-days');
  if (index === -1) return undefined;
  const value = Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value < 0) {
    console.error('--max-age-days needs a whole number of days');
    process.exit(2);
  }
  return value;
}

const today = new Date().toISOString().slice(0, 10);
let rows;
let sourceDate;
try {
  rows = JSON.parse(readFileSync(join(dir, 'model_prices.json'), 'utf-8'));
  sourceDate = JSON.parse(readFileSync(join(dir, 'model_prices.source.json'), 'utf-8')).source_date;
} catch (error) {
  console.error(`Cannot read the bundled LiteLLM prices: ${error.message}`);
  process.exit(1);
}

const problems = checkBundledPrices({ rows, sourceDate, today, maxAgeDays: maxAgeDays() });
if (problems.length > 0) {
  console.error('The bundled LiteLLM prices are not fit to ship:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Bundled LiteLLM prices are fine: ${Object.keys(rows).length} rows, source_date ${sourceDate} (${ageInDays(sourceDate, today)} days old)`
);
