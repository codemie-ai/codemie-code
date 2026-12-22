#!/usr/bin/env node

/**
 * CodeMie Proxy Daemon entry point
 * Imports compiled daemon from dist/
 */
import { handoff, handsBack } from './handoff.js';

// The active version folder runs the daemon when one is installed; else the global copy.
if (!(await handoff('proxy-daemon'))) {
  // Not loadCommand: importing this module also runs the daemon, so an error here is a load failure
  // only while none of its code has started.
  try {
    await import('../dist/bin/proxy-daemon.js');
  } catch (error) {
    if (handsBack(error)) throw error;
    process.stderr.write(`[proxy-daemon] Fatal: ${error.message}\n`);
    process.exit(1);
  }
}
