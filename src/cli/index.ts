#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHookInvocation } from './hook-invocation.js';
import { enableHookCompileCache } from './hook-compile-cache.js';

// A hook starts on every agent tool call and must answer fast: it runs from the one-file bundle the build makes
// (hook.bundle.mjs, scripts/bundle-hook.mjs) or, without it, from its own light entry instead of building the whole
// command tree. Every other invocation loads the full CLI. Nothing but node: built-ins and the check above is imported
// statically.
if (isHookInvocation(process.argv)) {
  const bundle = fileURLToPath(new URL('./hook.bundle.mjs', import.meta.url));
  if (existsSync(bundle)) {
    enableHookCompileCache();
    // A file:// URL: on Windows a bare absolute path (D:\...) is not a valid ESM specifier.
    await import(pathToFileURL(bundle).href);
  } else {
    const { runHookEntry } = await import('./hook-entry.js');
    await runHookEntry(process.argv);
  }
} else {
  await import('./main.js');
}
