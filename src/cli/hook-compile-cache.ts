import module from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Turns on Node's compile cache for a hook run (Node 22.1+; older versions have no `module.enableCompileCache`, and
 * nothing happens there). A hook starts a new process on every agent tool call, and without a cache each one parses and
 * compiles the same modules again, which on a slow CPU is most of its cost; with it, only the first run compiles. The
 * cache sits in the CodeMie home, keyed by Node's own rules (file path, content and Node version). A cache that cannot be
 * made or written never fails the hook.
 */
export function enableHookCompileCache(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const enable = (module as { enableCompileCache?: (directory?: string) => unknown }).enableCompileCache;
    if (typeof enable !== 'function') return;
    // The same rule as getCodemieHome() (utils/paths.ts), which this file does not import: it must load before any module does.
    const home = env.CODEMIE_HOME || join(homedir(), '.codemie');
    enable(join(home, 'cache', 'node-compile'));
  } catch {
    // A missing or unwritable cache directory only costs the speed-up.
  }
}
