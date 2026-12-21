#!/usr/bin/env node

/**
 * CodeMie Proxy Daemon entry point
 * Imports compiled daemon from dist/
 */
import { handoff } from './handoff.js';

// The active version folder runs the daemon when one is installed; else the global copy.
if (!(await handoff('proxy-daemon'))) {
  import('../dist/bin/proxy-daemon.js').catch((error) => {
    process.stderr.write(`[proxy-daemon] Fatal: ${error.message}\n`);
    process.exit(1);
  });
}
