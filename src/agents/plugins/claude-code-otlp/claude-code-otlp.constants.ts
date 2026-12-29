/** Internal agent key. Canonical everywhere: the `--agent claude-code-otlp` flag */
export const CLAUDE_CODE_OTLP_AGENT_NAME = 'claude-code-otlp';

/**
 * Agents whose hook sessions also emit OTEL. The otlp-spool gate waits for OTEL only for these;
 * a hooks-only session from any other named agent is forwarded at once.
 */
export const OTEL_EXPECTING_AGENT_NAMES: readonly string[] = [CLAUDE_CODE_OTLP_AGENT_NAME];
