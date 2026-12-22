#!/usr/bin/env node

/**
 * Refreshes the bundled LiteLLM price file (src/utils/litellm/model_prices.json) and its sidecar
 * (model_prices.source.json: source_date, the LiteLLM commit it was taken from and the pinned URL).
 * Run via `npm run prices:update`; scripts/release.sh runs it when a release is prepared, because the
 * CLI downloads nothing at run time: a new price list reaches users with a new release.
 *
 *   node scripts/update-litellm-prices.mjs [--dry-run] [--accept-jumps] [--trim-only]
 *
 * The source is pinned: the commit SHA of LiteLLM's `main` is read with `git ls-remote` (no API rate
 * limit) and the file is downloaded at that SHA, so the result can be reproduced. The download is
 * validated with the same usable rule as src/utils/litellm-prices.ts (isUsableLiteLlmFile): >= 500
 * entries and at least one claude-* key with a numeric input_cost_per_token. It is then trimmed
 * (scripts/litellm-trim.mjs) to the rows and price fields the CLI reads, which keeps every price the
 * same and the file a fraction of the upstream ~5 MB that every hook process would otherwise parse.
 *
 * Before anything is written the update is compared with the bundled copy and summarized (rows
 * added, removed and changed). More than MAX_JUMPS models whose input rate moved by more than x10
 * means a broken upstream: the update is refused, unless `--accept-jumps` says the change is real.
 * `--dry-run` downloads, checks and summarizes but writes nothing. `--trim-only` re-trims the
 * current bundled file in place without downloading; the sidecar is left as it is.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trimLiteLlmPrices } from './litellm-trim.mjs';
import { MAX_JUMPS, JUMP_FACTOR, MIN_ENTRIES, isUsableFile, summarizeUpdate } from './litellm-prices-tools.mjs';

const REPO_URL = 'https://github.com/BerriAI/litellm.git';
const RAW_BASE = 'https://raw.githubusercontent.com/BerriAI/litellm';
const FILE_NAME = 'model_prices_and_context_window.json';
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 60_000;
const SHOWN_CHANGES = 10;

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(rootDir, 'src/utils/litellm');
const pricesFile = join(outDir, 'model_prices.json');
const sidecarFile = join(outDir, 'model_prices.source.json');

const dryRun = process.argv.includes('--dry-run');
const acceptJumps = process.argv.includes('--accept-jumps');

function assertUsable(json, what) {
  if (!isUsableFile(json)) {
    throw new Error(`${what} is not usable (needs >= ${MIN_ENTRIES} entries and a priced claude-* key)`);
  }
}

/** The commit SHA of LiteLLM's `main`, from `git ls-remote` (the GitHub API is rate-limited). */
function latestLiteLlmSha() {
  const output = execFileSync('git', ['ls-remote', REPO_URL, 'refs/heads/main'], {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  const sha = /^([0-9a-f]{40})\s/.exec(output)?.[1];
  if (!sha) throw new Error(`Cannot read the LiteLLM main commit from ${REPO_URL}: ${output.trim() || 'empty answer'}`);
  return sha;
}

/** GET `url` as text, with a timeout and a few attempts. */
async function fetchText(url) {
  let lastError;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < FETCH_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  throw new Error(`Fetching ${url} failed after ${FETCH_ATTEMPTS} attempts: ${lastError?.message ?? lastError}`);
}

/** Trims `rows` and checks the result is still usable; returns the trimmed rows. */
function trimmed(rows) {
  const result = trimLiteLlmPrices(rows);
  assertUsable(result, 'Trimmed LiteLLM price file');
  return result;
}

/** Writes the trimmed rows, one row per line: compact, and a price change is still a one-line diff. */
function writeRows(rows) {
  mkdirSync(outDir, { recursive: true });
  const lines = Object.entries(rows).map(([key, row]) => `${JSON.stringify(key)}:${JSON.stringify(row)}`);
  writeFileSync(pricesFile, `{\n${lines.join(',\n')}\n}\n`, 'utf-8');
}

const perMillion = (rate) => (typeof rate === 'number' ? (rate * 1_000_000).toPrecision(4) : 'n/a');

function printSummary(summary, previousRows, nextRows) {
  console.log(
    `Compared with the bundled copy: ${summary.added.length} rows added, ${summary.removed.length} removed, ${summary.changed.length} with changed rates`
  );
  for (const key of summary.changed.slice(0, SHOWN_CHANGES)) {
    console.log(
      `  ${key}: input $${perMillion(previousRows[key]?.input_cost_per_token)} -> $${perMillion(nextRows[key]?.input_cost_per_token)} per 1M tokens`
    );
  }
  if (summary.changed.length > SHOWN_CHANGES) console.log(`  … and ${summary.changed.length - SHOWN_CHANGES} more`);
  console.log(`Models whose input rate moved by more than x${JUMP_FACTOR}: ${summary.jumps.length}`);
  for (const { key, from, to } of summary.jumps) {
    console.log(`  ${key}: $${perMillion(from)} -> $${perMillion(to)} per 1M tokens`);
  }
}

if (process.argv.includes('--trim-only')) {
  const rows = JSON.parse(readFileSync(pricesFile, 'utf-8'));
  assertUsable(rows, 'Bundled LiteLLM price file');
  const kept = trimmed(rows);
  if (!dryRun) writeRows(kept);
  console.log(
    `${dryRun ? 'Would trim' : 'Trimmed'} bundled LiteLLM prices: ${Object.keys(rows).length} -> ${Object.keys(kept).length} entries`
  );
} else {
  const sha = latestLiteLlmSha();
  const url = `${RAW_BASE}/${sha}/${FILE_NAME}`;
  const body = await fetchText(url);

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`Downloaded LiteLLM price file is not valid JSON: ${error.message}`);
  }
  assertUsable(parsed, 'Downloaded LiteLLM price file');

  const sourceDate = new Date().toISOString().slice(0, 10);
  const kept = trimmed(parsed);
  const previous = existsSync(pricesFile) ? JSON.parse(readFileSync(pricesFile, 'utf-8')) : {};
  const summary = summarizeUpdate(previous, kept);

  console.log(
    `LiteLLM ${sha.slice(0, 7)} (${sourceDate}): ${Object.keys(parsed).length} entries, ${Object.keys(kept).length} priced rows kept`
  );
  printSummary(summary, previous, kept);

  if (summary.jumps.length > MAX_JUMPS && !acceptJumps) {
    throw new Error(
      `Refused: ${summary.jumps.length} models moved more than x${JUMP_FACTOR} (the limit is ${MAX_JUMPS}); that looks like a broken upstream. Check the list above and, if the change is real, run again with --accept-jumps.`
    );
  }

  if (dryRun) {
    console.log('Dry run: nothing was written.');
  } else {
    writeRows(kept);
    writeFileSync(sidecarFile, JSON.stringify({ source_date: sourceDate, sha, url }, null, 2) + '\n', 'utf-8');
    console.log(`Updated LiteLLM prices: source_date ${sourceDate}, LiteLLM ${sha}`);
  }
}
