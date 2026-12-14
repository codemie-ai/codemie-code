/**
 * Whether analytics is collected for the current session (`CODEMIE_SESSION_ID`) or, without one, for this machine and
 * folder: collected, not collected on purpose, or held for work consent. Every reader is an injected dependency wired
 * to the existing gates and stores; the answer carries a closed reason and a table fix only, never env values or paths.
 */
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { recordKey, readRecord, type EvidenceRecord } from '@/agents/core/evidence/record-store.js';
import { stopReason, type StopReason } from '@/agents/core/evidence/stop-marker.js';
import { consentScope } from '@/agents/core/evidence/session-scope.js';
import { lookupConsent, type ConsentLookup, type ConsentScope } from '@/agents/core/evidence/consent-store.js';
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { evaluateCopilotAnalyticsGate } from '@/agents/core/copilot-analytics-gate.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { destinationFromEnv } from '../../shared/analytics-collection/destination.js';
import { ANALYTICS_CONNECTORS, listActiveAnalyticsConnectors } from '../../proxy/analytics-connectors.js';
import type { AnalyticsConnectorId } from '../../proxy/analytics-targets.js';
import { fixFor, type Fix, type HealthResult, type TOP_REASONS } from './contract.js';

export type TopReason = (typeof TOP_REASONS)[number];
/** A state's reason: a top reason, or `other` for a gate that could not decide (a fault, not an opt-out). */
export type StateReason = TopReason | 'other';

export interface SessionStateInput {
  mode: HealthResult['mode'];
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** `CODEMIE_SESSION_ID`; absent or blank = machine scope. */
  sessionId?: string;
  /** The connector `CODEMIE_AGENT` runs on (`connectorForAgent`); graded at session scope only. */
  connector?: AnalyticsConnectorId;
}

export interface SessionCollectionState {
  scope: HealthResult['scope'];
  state: HealthResult['state'];
  reason: StateReason;
  fix?: Fix;
  /** The connector whose reason speaks for the folder at machine scope; its connect fix needs it when printed. */
  connector?: AnalyticsConnectorId;
}

/** A connector gate's decision for a folder, as the Claude and Copilot gates answer it. */
export interface GateAnswer {
  tracked: boolean;
  reason?: string;
}

export interface SessionStateDeps {
  /** The connector's analytics gate for `cwd` (enabled flag, project exclusion, connector scope). */
  gate(connector: AnalyticsConnectorId, cwd: string): Promise<GateAnswer>;
  /** Whether the connector is connected (hooks installed / scope enabled). */
  isConnected(connector: AnalyticsConnectorId): Promise<boolean>;
  /** The connected connectors, in table order. */
  connectedConnectors(): Promise<AnalyticsConnectorId[]>;
  /** The reason of the session's stop marker; undefined with none. May throw (unreadable): the consent store answers. */
  stopReason(key: string): Promise<StopReason | undefined>;
  /** The session's evidence record (its frozen funding route); undefined with none. */
  sessionRecord(key: string): Promise<EvidenceRecord | undefined>;
  /** The work consent for this owner, backend and project in `cwd`. */
  consentFor(scope: ConsentScope, cwd: string): Promise<ConsentLookup>;
}

export const defaultSessionStateDeps: SessionStateDeps = {
  async gate(connector, cwd) {
    return connector === CLAUDE_CODE_OTLP_AGENT_NAME
      ? evaluateClaudeAnalyticsGate(cwd)
      : evaluateCopilotAnalyticsGate(connector, cwd);
  },
  async isConnected(connector) {
    const entry = ANALYTICS_CONNECTORS.find((c) => c.id === connector);
    return entry ? entry.isActive() : false;
  },
  async connectedConnectors() {
    return (await listActiveAnalyticsConnectors()).map((c) => c.id);
  },
  stopReason,
  async sessionRecord(key) {
    const found = await readRecord(key);
    return found && (found.kind === 'created' || found.kind === 'existing') ? found.record : undefined;
  },
  consentFor: lookupConsent,
};

/**
 * Gate reasons, Claude's and Copilot's, in the top vocabulary; any other untracked reason stops collection too. A gate
 * fault (a corrupt preferences or scope file, an allowlist that cannot be resolved) is `other`, graded warn: never read
 * as an opt-out.
 */
const GATE_REASONS: Record<string, StateReason> = {
  disabled: 'collection_disabled',
  'analytics-disabled': 'collection_disabled',
  'project-excluded': 'project_excluded',
  'not-in-allowlist': 'project_excluded',
  'scope-untracked': 'project_excluded',
  'scope-disabled': 'hooks_not_installed',
  'preferences-corrupt': 'other',
  'scope-corrupt': 'other',
  'allowlist-unresolved': 'other',
};

/** Stop-marker reasons that mean the session waits for work consent. */
const CONSENT_STOPS: ReadonlySet<StopReason> = new Set<StopReason>(['work_consent_required', 'consent_missing']);

const answer = (
  scope: SessionCollectionState['scope'],
  state: SessionCollectionState['state'],
  reason: StateReason,
  connector?: AnalyticsConnectorId
): SessionCollectionState => {
  const fix = fixFor(reason, connector);
  return { scope, state, reason, ...(fix ? { fix: { ...fix } } : {}) };
};

/** Why `connector` does not collect for `cwd`, or undefined when it does. */
async function connectorReason(connector: AnalyticsConnectorId, cwd: string, deps: SessionStateDeps): Promise<StateReason | undefined> {
  const decision = await deps.gate(connector, cwd);
  if (!decision.tracked) return GATE_REASONS[decision.reason ?? ''] ?? 'collection_disabled';
  // The Claude gate models opt-outs only: with no CodeMie hooks nothing runs at all.
  return (await deps.isConnected(connector)) ? undefined : 'hooks_not_installed';
}

/** The session's evidence-record key, from the launch's owner and environment; undefined when either is absent. */
function sessionKey(env: NodeJS.ProcessEnv, sessionId: string): string | undefined {
  const launch = destinationFromEnv(env);
  if (launch?.source !== 'session-proxy' || !launch.owner || !launch.environmentUrl) return undefined;
  try {
    return recordKey(apiIdentity(launch.environmentUrl), ownerHash(launch.owner), sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Whether the session is held for work consent: its stop marker says so, else a subscription without consent in `cwd`.
 * Only a session-proxy launch can be held (personal-subscription sessions run through the session proxy); any other
 * launch has no record key and is never held.
 */
async function heldForConsent(input: SessionStateInput, sessionId: string, deps: SessionStateDeps): Promise<boolean> {
  const key = sessionKey(input.env, sessionId);
  if (!key) return false;
  try {
    const reason = await deps.stopReason(key);
    if (reason && CONSENT_STOPS.has(reason)) return true;
  } catch {
    // Unreadable marker: the consent store answers.
  }
  let record: EvidenceRecord | undefined;
  try {
    record = await deps.sessionRecord(key);
  } catch {
    return false;
  }
  if (record?.funding_route !== 'subscription') return false;
  try {
    return (await deps.consentFor(consentScope(record), input.cwd)).kind === 'none';
  } catch {
    return false;
  }
}

async function machineState(input: SessionStateInput, deps: SessionStateDeps): Promise<SessionCollectionState> {
  const connected = await deps.connectedConnectors();
  if (connected.length === 0) return answer('machine', 'not-collected', 'not_configured');
  const reasons: StateReason[] = [];
  for (const connector of connected) {
    const reason = await connectorReason(connector, input.cwd, deps);
    if (!reason) return answer('machine', 'collected', 'ok');
    reasons.push(reason);
  }
  // None collects: the first connected connector's reason speaks for the folder.
  return { ...answer('machine', 'not-collected', reasons[0], connected[0]), connector: connected[0] };
}

/** Whether analytics is collected, not collected (with why) or held, for the session or, without one, the machine. */
export async function sessionCollectionState(
  input: SessionStateInput,
  deps: SessionStateDeps = defaultSessionStateDeps
): Promise<SessionCollectionState> {
  const sessionId = input.sessionId?.trim() || undefined;
  const scope = sessionId ? 'session' : 'machine';
  if (input.mode === 'none') return answer(scope, 'not-collected', 'collection_disabled');
  if (!sessionId) return machineState(input, deps);

  // A session-proxy launch asked for its analytics itself: always tracked, whatever the connector's filters say.
  if (destinationFromEnv(input.env)?.source !== 'session-proxy') {
    if (!input.connector) return answer(scope, 'not-collected', 'not_configured');
    const reason = await connectorReason(input.connector, input.cwd, deps);
    if (reason) return answer(scope, 'not-collected', reason, input.connector);
  }
  if (await heldForConsent(input, sessionId, deps)) return answer(scope, 'held', 'work_consent_required');
  return answer(scope, 'collected', 'ok');
}
