#!/usr/bin/env node
/**
 * Standalone launcher: `node scripts/orca-plugin.mjs install|update|status [--yes]`.
 * Runs the same shared logic as `codemie orca-plugin` (consent flow, hashes and approval live in dist only).
 */
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Run with a bare argv; `createDeps` is for tests. Returns the exit code. */
export async function main(argv, createDeps) {
  const { runOrcaPluginCli } = await import(
    pathToFileURL(join(root, 'dist', 'cli', 'commands', 'orca-plugin.js')).href
  );
  return runOrcaPluginCli(argv, createDeps);
}

const isEntry = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
