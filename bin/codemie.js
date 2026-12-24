#!/usr/bin/env node

/**
 * CodeMie CLI Wrapper
 * Entry point for the codemie executable
 *
 * `codemie hook` starts on every agent tool call (twice) and must answer inside the agent's hook timeout, so it runs from
 * one bundled file, dist/cli/hook.bundle.mjs (scripts/bundle-hook.mjs, made by `npm run build`): one read instead of the
 * ~700 files of its module graph, which cost seconds on a slow file system. The bundle does what the start-up below does
 * for a hook (silent logger console, silent migrations). Without the bundle (a checkout compiled with tsc only) the
 * start-up runs as before. `--task` hands any invocation to the built-in agent, so it is not a hook run.
 * Nothing but node: built-ins is imported before that decision.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { consumeRelaunchMarker } from './relaunch.js';

const hookBundle = fileURLToPath(new URL('../dist/cli/hook.bundle.mjs', import.meta.url));

if (process.argv[2] === 'hook' && !process.argv.includes('--task') && existsSync(hookBundle)) {
  // Tolerate EPIPE when the agent closes the pipe early, as the start-up does.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', err => {
      if (err && err.code === 'EPIPE') process.exit(0);
      throw err;
    });
  }
  consumeRelaunchMarker();
  // Before the bundle's modules load, so the first run's compiled code serves every later one.
  const { enableHookCompileCache } = await import('../dist/cli/hook-compile-cache.js');
  enableHookCompileCache();
  // A file:// URL: on Windows a bare absolute path (D:\...) is not a valid ESM specifier.
  await import(pathToFileURL(hookBundle).href);
} else {
  await import('./codemie-startup.js');
}
