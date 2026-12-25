/**
 * A stand-in `claude` executable for tests that run a real `codemie-claude` launch without Claude Code installed.
 * Put its directory first on PATH (`runIsolatedCli(..., { pathPrefix })`). Node spawns it without a shell, so Windows
 * needs a real .exe and POSIX a script.
 */

import { chmodSync, copyFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { realDir } from './isolated-cli.js';

export interface ClaudeShimOptions {
  /**
   * POSIX only. The shim then also records, into the directory named by `$SHIM_CAPTURE` in its environment, the file
   * (or JSON) passed as `--settings` as `settings.json`, while the launch still holds it, and its environment as
   * `env.txt`.
   */
  capture?: boolean;
}

const CAPTURE_SCRIPT = `#!/bin/sh
case "$1" in --version|-v) echo 9.9.9; exit 0;; esac
prev=""
for arg in "$@"; do
  if [ "$prev" = "--settings" ]; then
    if [ -f "$arg" ]; then cat "$arg" > "$SHIM_CAPTURE/settings.json"; else printf '%s' "$arg" > "$SHIM_CAPTURE/settings.json"; fi
  fi
  prev="$arg"
done
env > "$SHIM_CAPTURE/env.txt"
exit 0
`;

/** Creates `dir` with the shim in it and returns its real path. Without `capture` it only answers its version. */
export function createClaudeShim(dir: string, options: ClaudeShimOptions = {}): string {
  const shimDir = realDir(dir);
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, join(shimDir, 'claude.exe'));
  } else {
    const script = join(shimDir, 'claude');
    writeFileSync(script, options.capture ? CAPTURE_SCRIPT : '#!/bin/sh\necho 9.9.9\n', 'utf-8');
    chmodSync(script, 0o755);
  }
  return shimDir;
}
