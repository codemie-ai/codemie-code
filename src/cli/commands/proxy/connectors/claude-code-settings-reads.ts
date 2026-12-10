/** Reads of Claude Code's settings that the local folder's plan makes. */

import { dirname } from 'node:path';
import { getClaudeSettingsPath } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { readSettingsFile } from './claude-code-otlp.js';

/** The folder of the Claude Code settings this connector writes: Claude Code's own folder on this machine. */
export function claudeCodeHome(): string {
  return dirname(getClaudeSettingsPath());
}

/**
 * The per-signal OTLP endpoint keys the Claude Code settings set: CodeMie writes none of them, so each sends that
 * signal elsewhere. A file that cannot be read or does not parse throws the reader's `ConfigurationError`.
 */
export async function readClaudeCodeSignalEndpoints(): Promise<string[]> {
  const env = (await readSettingsFile(getClaudeSettingsPath())).env ?? {};
  return ['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']
    .filter((key) => env[key] !== undefined);
}
