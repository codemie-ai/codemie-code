import { tmpdir } from 'os';
import { join } from 'path';
import { writeFileSync, unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import { logger } from '../../utils/logger.js';

// Environment variable size limit (conservative - varies by platform)
// Linux: ~128KB per var, Windows: ~32KB total env block
export const MAX_ENV_SIZE = 32 * 1024;

// Track temp config files for cleanup on process exit
const tempConfigFiles: string[] = [];
let cleanupRegistered = false;

/** Signals that end the launcher without running its `exit` handlers unless something handles them. */
const TEARDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** Removes every temp config written so far (best effort); a file already gone is not an error. */
function removeTempConfigFiles(agentTag: string): void {
  for (const file of tempConfigFiles.splice(0)) {
    try {
      unlinkSync(file);
      logger.debug(`[${agentTag}] Cleaned up temp config: ${file}`);
    } catch {
      // Ignore cleanup errors - file may already be deleted
    }
  }
}

/**
 * Register the temp file cleanup (best effort): on process exit, and on a signal-driven teardown, where `exit`
 * handlers do not run by themselves. A file may carry the session proxy's launch key, so it must not outlive the
 * launcher. It is never removed earlier: the agent reads its settings file again during the session (`--resume`).
 * Only registers once, even if called multiple times.
 */
function registerCleanupHandler(agentTag: string): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  process.on('exit', () => removeTempConfigFiles(agentTag));
  for (const signal of TEARDOWN_SIGNALS) {
    const onSignal = (): void => {
      removeTempConfigFiles(agentTag);
      // Another listener (the launcher's own signal handling) decides how the process ends. With none, this listener
      // must not swallow the signal: it steps aside and the signal is raised again for its default action.
      if (process.listenerCount(signal) > 1) return;
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

/**
 * Write config JSON to a temp file as fallback when env var size is exceeded.
 * Returns the temp file path.
 *
 * @param configJson - The JSON string to write
 * @param agentTag - Agent identifier for temp file naming and log messages (e.g. 'opencode', 'codemie-code')
 */
export function writeConfigToTempFile(configJson: string, agentTag: string): string {
  const configPath = join(
    tmpdir(),
    `codemie-${agentTag}-config-${process.pid}-${Date.now()}.json`
  );
  writeFileSync(configPath, configJson, { encoding: 'utf-8', mode: 0o600 });
  tempConfigFiles.push(configPath);
  registerCleanupHandler(agentTag);
  return configPath;
}

/**
 * Like writeConfigToTempFile, for config that carries a credential: a per-launch unique path,
 * created exclusively (`wx`, never through a pre-placed file) and readable by the owner only (0600).
 * Removed on process exit and on a signal-driven teardown like every other temp config (the named exception to
 * "no tokens in plaintext files" in `.ai-run/guides/security/security-practices.md`).
 */
export function writeSecretConfigToTempFile(configJson: string, agentTag: string): string {
  const configPath = join(tmpdir(), `codemie-${agentTag}-config-${process.pid}-${randomUUID()}.json`);
  writeFileSync(configPath, configJson, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  tempConfigFiles.push(configPath);
  registerCleanupHandler(agentTag);
  return configPath;
}
