/**
 * Classifier-usage event builder and idempotency check.
 *
 * Records auto-mode classifier calls as `agent.usage.request` events with
 * `is_classifier_call: true` marker. Dedup checks the marker plus request_id,
 * never bare event type, so an ordinary unmarked usage record for the same
 * session is never mistaken for an already-recorded classifier call (AR-5).
 *
 * Backend alignment note: cost rollup code confirmed that `model`/`model_raw`
 * on the event must stay, respectively, the upstream-routed value and the
 * originally-requested model — never swapped or collapsed into one field.
 */

import { buildUsageRequestEvent } from '@/agents/plugins/claude-code-otlp/transcript/usage-request.js';
import type { OpenUsageRequest } from '@/agents/plugins/claude-code-otlp/transcript/parse-state.js';
import { stableEventId, TEMPLATE_FIELDS } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.usage.js';
import { listHookRecords } from './otlp-spool/copilot-usage-spool.js';
import { withSessionSegment } from './otlp-spool/session-destination.js';
import type { SessionAnalyticsDestination } from '../proxy-types.js';

export interface BuildClassifierUsageEventInput {
  sessionId: string;
  requestId: string;
  model: string;
  modelRaw: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreation5mTokens: number;
    cacheCreation1hTokens: number;
  };
  stopReason: string;
  isApiError: boolean;
  timestamp: string;
  templateFields: Record<string, unknown> | undefined;
  fallbackEmail: string;
}

/**
 * Assemble an `agent.usage.request` event for a detected classifier call,
 * tagged `is_classifier_call: true`. Applies template fields if present;
 * falls back to `fallbackEmail` and `identity_source: 'jwt'` if any of
 * `user_email`, `developer_name`, `identity_source` are missing from template.
 */
export function buildClassifierUsageEvent(input: BuildClassifierUsageEventInput): Record<string, unknown> {
  // Build an OpenUsageRequest-shaped object with neutral defaults
  const openUsageRequest: OpenUsageRequest = {
    requestId: input.requestId,
    messageId: input.requestId, // Same value for both — classifier calls have no separate message id
    model: input.model,
    modelRaw: input.modelRaw,
    timestamp: input.timestamp,
    speed: '',
    inferenceGeo: '',
    serviceTier: '',
    inputTokens: input.usage.inputTokens,
    cacheCreation5mTokens: input.usage.cacheCreation5mTokens,
    cacheCreation1hTokens: input.usage.cacheCreation1hTokens,
    cacheReadTokens: input.usage.cacheReadTokens,
    outputTokens: input.usage.outputTokens,
    thinkingTokens: null,
    webSearchRequests: 0,
    webFetchRequests: 0,
    scopeKind: 'main',
    scopeName: '',
    agentId: '',
    agentType: '',
    stopReason: input.stopReason,
    isApiError: input.isApiError,
    gitBranch: '',
  };

  // Build the base event
  const result = buildUsageRequestEvent(input.sessionId, openUsageRequest) as Record<string, unknown>;

  // Apply template fields if present
  if (input.templateFields) {
    for (const key of TEMPLATE_FIELDS) {
      if (input.templateFields[key] !== undefined) {
        result[key] = input.templateFields[key];
      }
    }
  }

  // Check if any of user_email, developer_name, identity_source were set from templateFields
  const hasUserEmail = result.user_email !== undefined;
  const hasDeveloperName = result.developer_name !== undefined;
  const hasIdentitySource = result.identity_source !== undefined;

  // Apply fallback only when NONE of the three came from templateFields — a templateFields that
  // supplies some (but not all) of them must never have the already-correct ones clobbered.
  if (!hasUserEmail && !hasDeveloperName && !hasIdentitySource) {
    result.user_email = input.fallbackEmail;
    result.developer_name = input.fallbackEmail;
    result.identity_source = 'jwt';
  }

  // Set classifier marker and event_id
  result.is_classifier_call = true;
  result.event_id = stableEventId('agent.usage.request', input.sessionId, input.requestId);

  return result;
}

/**
 * Check whether a classifier-usage record for the given session and request_id
 * has already been recorded. Checks for `is_classifier_call: true` marker,
 * never bare event type, so an ordinary unmarked usage record is never mistaken
 * for an already-recorded classifier call (AR-5). Reads the session's own spool segment when
 * `destination` is given — a session proxy's own (EPMCDME-18309, #956); the root spool otherwise.
 */
export async function isClassifierUsageRecorded(
  sessionId: string,
  requestId: string,
  destination?: SessionAnalyticsDestination
): Promise<boolean> {
  const records = await withSessionSegment(sessionId, destination, () => listHookRecords(sessionId));
  return records.some(
    (r) => r.type === 'agent.usage.request' && r.is_classifier_call === true && r.request_id === requestId
  );
}
