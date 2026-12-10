#!/usr/bin/env node

/**
 * Bundles the Claude Code statusline into a single self-contained ESM artifact.
 *
 * statusline.ts runs standalone: Claude Code invokes it as `node <path>` from
 * ~/.claude/settings.json as a detached process after the CLI itself has already exited, so it
 * cannot resolve node_modules or import from the rest of the project at runtime. Bundling lets
 * its source stay normal TypeScript with normal project imports (@/utils/...) while still
 * deploying as one flat file with zero sibling dependencies. statusline-installer.ts reads this
 * script's output and writes it into ~/.claude/ — see that file for the deploy path.
 *
 * Entry point is the TypeScript SOURCE (not tsc's dist/ output): esbuild transpiles TS itself
 * and resolves the project's `@/*` path alias directly from tsconfig.json, so this step has no
 * ordering dependency on `tsc`/`tsc-alias` — type-checking still happens separately via
 * `npm run typecheck` / `tsc` in the build chain, this step only needs valid syntax.
 */

import * as esbuild from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

// Prices inlined into the bundle: the statusline prices with the LiteLLM file bundled with the
// package (the same file loadLiteLlmPrices() reads, so it prices with the same file as price_meta);
// nothing is downloaded at run time. It holds every priced row of that file, not only Claude's: a
// session can run any model through the router, and the statusline must price it as the analytics
// report does. Rows are packed to their price fields. CodeMie's own rows (CODEMIE_PRICES) are
// compiled into the bundle from litellm-rows.ts. The card's signature (its date plus a hash of the
// packed rows) is also defined on its own (__CODEMIE_PRICE_SIGNATURE__), so the cost-cache key is
// built without parsing the card and changes whenever any price in it does.
// The bundled file is read directly (never through loadLiteLlmPrices()). Runs after `tsc`, which is
// where dist/utils/litellm-rows.js comes from (see the `build` script).
const rowsModule = join(rootDir, 'dist/utils/litellm-rows.js');
let packLiteLlmRows;
let isUsableLiteLlmFile;
try {
  ({ packLiteLlmRows, isUsableLiteLlmFile } = await import(pathToFileURL(rowsModule).href));
} catch (error) {
  throw new Error(`Cannot embed the fallback prices: ${rowsModule} is missing — run \`tsc\` (npm run build) first. ${error.message}`);
}

const litellmDir = join(rootDir, 'src/utils/litellm');
const allRows = JSON.parse(readFileSync(join(litellmDir, 'model_prices.json'), 'utf-8'));
const { source_date: sourceDate } = JSON.parse(readFileSync(join(litellmDir, 'model_prices.source.json'), 'utf-8'));
if (typeof sourceDate !== 'string' || !isUsableLiteLlmFile(allRows)) {
  throw new Error(`Cannot embed the fallback prices: ${litellmDir} holds no usable LiteLLM price file`);
}
const packedRows = packLiteLlmRows(allRows);
const fallbackPrices = { sourceDate, rows: packedRows };
const priceSignature = `${sourceDate}+${createHash('sha256').update(JSON.stringify(packedRows)).digest('hex').slice(0, 12)}`;

await esbuild.build({
  entryPoints: [join(rootDir, 'src/agents/plugins/claude/plugin/statusline.ts')],
  outfile: join(rootDir, 'dist/agents/plugins/claude/plugin/statusline.bundle.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  tsconfig: join(rootDir, 'tsconfig.json'),
  define: {
    __CODEMIE_FALLBACK_PRICES__: JSON.stringify(JSON.stringify(fallbackPrices)),
    __CODEMIE_PRICE_SIGNATURE__: JSON.stringify(priceSignature),
  },
  logLevel: 'info',
});

console.log('Statusline bundled successfully!');
