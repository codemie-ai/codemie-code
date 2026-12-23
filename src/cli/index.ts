#!/usr/bin/env node

import { isHookInvocation } from './hook-invocation.js';

// A hook starts on every agent tool call and must answer fast: it runs its own light entry instead of building the
// whole command tree. Every other invocation loads the full CLI. Nothing but the check above is imported statically.
if (isHookInvocation(process.argv)) {
  const { runHookEntry } = await import('./hook-entry.js');
  await runHookEntry(process.argv);
} else {
  await import('./main.js');
}
