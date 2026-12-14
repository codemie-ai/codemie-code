/**
 * The contract of `codemie analytics health --json`: one versioned, secret-free result. Every reason is a word of a
 * closed vocabulary and every fix comes from a fixed table keyed by reason, so no runtime text (paths, URLs, error
 * messages) can reach the output. Imports are types only: the module loads nothing heavy.
 */
import type { AnalyticsConnectorId } from '../../proxy/analytics-targets.js';
import type { DeliveryReason } from '../../proxy/delivery-health.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { COPILOT_CLI_AGENT_NAME } from '@/agents/plugins/copilot-cli/copilot-cli.constants.js';
import { CLAUDE_OTLP_FLAG, COPILOT_OTLP_FLAG } from '../../proxy/flag-list.js';
import { WORK_CONSENT_FIX } from '../../proxy/session-state.js';

export type Level = 'ok' | 'warn' | 'error' | 'unknown';
export type SignalName = 'proxy' | 'otel-delivery' | 'local-sync';

export const PROXY_REASONS = [
  'ok', 'down', 'unauthorized', 'upstream_error', 'foreign_process', 'outdated', 'watcher_unhealthy',
  'unchecked', 'timeout', 'other',
] as const;

export const DELIVERY_REASONS_CONTRACT = [
  'ok', 'credentials_expired', 'auth_rejected', 'identity_mismatch', 'send_failed', 'classification_unreachable',
  'classification_unsupported', 'unchecked', 'timeout', 'other',
] as const satisfies readonly (DeliveryReason | 'ok' | 'unchecked' | 'timeout' | 'other')[];

export const LOCAL_SYNC_REASONS = [
  'ok', 'skipped', 'stale', 'not_run_yet', 'failed', 'not_installed', 'disabled', 'refused', 'unchecked',
  'timeout', 'other',
] as const;

export const TOP_REASONS = [
  'ok', 'collection_disabled', 'project_excluded', 'hooks_not_installed', 'not_configured', 'work_consent_required',
] as const;

export interface Fix {
  /** Display text, never run. */
  text: string;
  /** A literal `codemie …` command from the table. */
  command?: string;
}
export interface Grade {
  level: Level;
  reason: string;
  fix?: Fix;
}
export interface SignalResult extends Grade {
  signal: SignalName;
  target?: 'webhook' | 'git';
}
export interface HealthResult {
  schema: 1;
  scope: 'session' | 'machine';
  mode: 'otel' | 'local' | 'none';
  state: 'collected' | 'not-collected' | 'held';
  level: Level;
  reason: string;
  fix?: Fix;
  signals: SignalResult[];
  /** Internal, never printed: the connector the composer graded, whose connect fix `hooks_not_installed` names. */
  connector?: AnalyticsConnectorId;
}

const RESTART: Fix = { text: 'Restart the CodeMie proxy.', command: 'codemie proxy restart' };
const LOGIN: Fix = { text: 'Sign in to CodeMie again.', command: 'codemie profile login' };
const SYNC_RUN: Fix = { text: 'Run the analytics sync.', command: 'codemie analytics sync run' };
const SYNC_STATUS: Fix = { text: 'Check the analytics sync status.', command: 'codemie analytics sync status' };

/** Fix per reason; a registry, so a later task adds its reason. No entry: the user decides, nothing to run. */
export const FIX_TABLE: Record<string, Fix> = {
  down: RESTART,
  unauthorized: LOGIN,
  upstream_error: RESTART,
  foreign_process: RESTART,
  outdated: RESTART,
  watcher_unhealthy: RESTART,
  credentials_expired: LOGIN,
  auth_rejected: LOGIN,
  identity_mismatch: RESTART,
  stale: SYNC_RUN,
  not_run_yet: SYNC_RUN,
  failed: SYNC_STATUS,
  refused: SYNC_STATUS,
  not_installed: { text: 'Run the `codemie analytics sync install` line your team lead shared.' },
  work_consent_required: WORK_CONSENT_FIX,
};

const hooksFix = (flag: string): Fix => ({
  text: 'Connect this client to CodeMie analytics.',
  command: `codemie proxy connect ${flag}`,
});

/** The connect fix of each connector, one literal per closed connector id. */
export const HOOKS_FIX: Record<AnalyticsConnectorId, Fix> = {
  [CLAUDE_CODE_OTLP_AGENT_NAME]: hooksFix(CLAUDE_OTLP_FLAG),
  [COPILOT_CLI_OTLP_AGENT_NAME]: hooksFix(COPILOT_OTLP_FLAG),
  [COPILOT_CHAT_OTLP_AGENT_NAME]: hooksFix(COPILOT_OTLP_FLAG),
};

/** The analytics connector a `CODEMIE_AGENT` value runs on, if any. */
export function connectorForAgent(agent: string | undefined): AnalyticsConnectorId | undefined {
  if (agent === 'claude' || agent === 'claude-acp') return CLAUDE_CODE_OTLP_AGENT_NAME;
  if (agent === COPILOT_CLI_AGENT_NAME) return COPILOT_CLI_OTLP_AGENT_NAME;
  return undefined;
}

/** The table fix of `reason` (the connector's connect fix for `hooks_not_installed`), or undefined when it has none. */
export function fixFor(reason: string, connector?: AnalyticsConnectorId): Fix | undefined {
  if (reason === 'hooks_not_installed') return connector === undefined ? undefined : HOOKS_FIX[connector];
  return Object.hasOwn(FIX_TABLE, reason) ? FIX_TABLE[reason] : undefined;
}

const RANK: Record<Level, number> = { ok: 0, unknown: 1, warn: 2, error: 3 };

/** The worst of `levels` (error > warn > unknown > ok); `ok` for none. */
export function worstLevel(levels: Level[]): Level {
  return levels.reduce<Level>((worst, level) => (RANK[level] > RANK[worst] ? level : worst), 'ok');
}

const SIGNAL_VOCAB: Record<SignalName, readonly string[]> = {
  proxy: PROXY_REASONS,
  'otel-delivery': DELIVERY_REASONS_CONTRACT,
  'local-sync': LOCAL_SYNC_REASONS,
};
const TOP_VOCAB: ReadonlySet<string> = new Set([
  ...TOP_REASONS, ...PROXY_REASONS, ...DELIVERY_REASONS_CONTRACT, ...LOCAL_SYNC_REASONS,
]);

function graded(reason: string, vocab: ReadonlySet<string> | readonly string[], connector?: AnalyticsConnectorId) {
  const closed = (vocab instanceof Set ? vocab.has(reason) : (vocab as readonly string[]).includes(reason)) ? reason : 'other';
  const fix = fixFor(closed, connector);
  return { reason: closed, ...(fix ? { fix: { ...fix } } : {}) };
}

/**
 * The result as printed: reasons closed to the vocabulary, fixes from the table, unknown fields dropped. The connector
 * of a fix is the one the composer graded (`r.connector`), else `connector`.
 */
export function serializeHealth(r: HealthResult, fallbackConnector?: AnalyticsConnectorId): HealthResult {
  const connector = r.connector ?? fallbackConnector;
  return {
    schema: 1,
    scope: r.scope,
    mode: r.mode,
    state: r.state,
    level: r.level,
    ...graded(r.reason, TOP_VOCAB, connector),
    signals: r.signals.map((s) => ({
      signal: s.signal,
      ...(s.target ? { target: s.target } : {}),
      level: s.level,
      ...graded(s.reason, SIGNAL_VOCAB[s.signal], connector),
    })),
  };
}
