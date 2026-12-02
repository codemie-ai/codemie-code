import type { StopReason } from '@/agents/core/evidence/stop-marker.js';
import {
  HOLD_REASONS,
  type DeliveryLossReason,
  type HoldReason,
} from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-project.js';

export type SessionStateId = 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent';

export interface SessionFacts {
  pending?: { binding: 'no_destination' | 'stored_segment' | 'other' };
  holdReason?: HoldReason;
  stopCode?: StopReason; // undefined = marker unreadable
  endingDiscardReason?: string;
  failure?: { reason: DeliveryLossReason; detail?: string; nextAt?: number };
  hasUnsent: boolean;
  project: string | null;
  storedLoginUrl?: string;
}

export interface SessionVerdict {
  state: SessionStateId | null;
  reason?: string; // hold reason, stop code, HTTP code or backend text
  command?: string; // printed by status and doctor
  doctorDetail?: string; // printed by doctor only
}

export interface SessionLine {
  id: string;
  mode: 'project' | 'local';
  project: string | null; // null = unknown
  environment: string | null;
  environmentIsCurrent?: true; // root session: the stored destination's
  lastDeliveryAt: string | null; // ISO time; project mode
  movedAt?: string | null; // local mode; null = not moved yet
  state: 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent' | null;
  reason?: string; // hold reason, stop code, HTTP code or backend text
  command?: string;
}

/** What a plan's `sessionLines()` answers. `olderDaemon`: the running daemon is older than the CLI (always false in local mode). */
export interface SessionReport {
  lines: SessionLine[];
  olderDaemon: boolean;
  /** Each line's doctor-only text (`SessionVerdict.doctorDetail`) by session id; kept beside `lines` so `--json` never carries it. */
  doctorDetails?: Record<string, string>;
}

const CONNECT_COMMAND = 'codemie proxy connect';
const CONSENT_COMMAND = 'codemie proxy analytics consent grant';
const RESEND_COMMAND = 'codemie proxy analytics resend';
const RESTART_COMMAND = 'codemie proxy restart';

/** Stop codes the backend (or its response) caused; any other code, or an unreadable marker, is a local stop. */
const BACKEND_STOP_CODES: readonly StopReason[] = ['contract_unsupported', 'consent_invalid', 'requires_session', 'response_unverified'];

type HoldRow = (facts: SessionFacts) => SessionVerdict;

const notSent = (reason: string, doctorDetail: string = reason): SessionVerdict => ({ state: 'not_sent', reason, doctorDetail });
const plainHold = (reason: HoldReason): HoldRow => () => notSent(reason);

const HOLD_ROWS: Record<HoldReason, HoldRow> = {
  work_consent_required: () => ({
    state: 'waiting_consent',
    reason: 'work_consent_required',
    command: CONSENT_COMMAND,
    doctorDetail: `then run ${RESEND_COMMAND} once a yes stands`,
  }),
  publication_stopped: ({ stopCode }) =>
    stopCode !== undefined && BACKEND_STOP_CODES.includes(stopCode)
      ? { state: 'rejected', reason: stopCode }
      : notSent(stopCode ?? 'publication_stopped'),
  analytics_endpoint_mismatch: () => notSent('analytics_endpoint_mismatch', RESTART_COMMAND),
  stamp_pending: plainHold('stamp_pending'),
  stamp_invalid: plainHold('stamp_invalid'),
  evidence_capacity: plainHold('evidence_capacity'),
  personal_not_forwardable: plainHold('personal_not_forwardable'),
  verdict_unavailable: plainHold('verdict_unavailable'),
  classification_unresolved: plainHold('classification_unresolved'),
  session_mismatch: plainHold('session_mismatch'),
  session_id_absent: plainHold('session_id_absent'),
  organization_encoding_unsupported: plainHold('organization_encoding_unsupported'),
  project_conflict: plainHold('project_conflict'),
  otlp_unparseable: plainHold('otlp_unparseable'),
  otlp_entry_too_large: plainHold('otlp_entry_too_large'),
  publication_contract_unavailable: plainHold('publication_contract_unavailable'),
};

/** Compile-time and load-time guard: every hold reason has a row. */
for (const reason of HOLD_REASONS) {
  if (!HOLD_ROWS[reason]) throw new Error(`session-state: no row for hold reason ${reason}`);
}

type FailureRow = (failure: NonNullable<SessionFacts['failure']>) => SessionVerdict;

const retryRow: FailureRow = ({ reason, nextAt }) =>
  notSent(reason, nextAt === undefined ? reason : `${reason}; next retry ${new Date(nextAt).toISOString()}`);

const FAILURE_ROWS: Record<DeliveryLossReason, FailureRow> = {
  delivery_rejected: ({ reason, detail }) => ({ state: 'rejected', reason: detail ?? reason }),
  destination_unavailable: retryRow,
  destination_hold: retryRow,
  response_unverified: retryRow,
  delivery_failed: retryRow,
};

/** One session's state and the command that fixes it. Pure; first matching row wins, in the order of the spec's table. */
export function sessionState(facts: SessionFacts): SessionVerdict {
  if (facts.pending) {
    if (facts.pending.binding === 'stored_segment' && facts.storedLoginUrl) {
      return { state: 'waiting_login', command: `codemie profile login --url ${facts.storedLoginUrl}` };
    }
    return { state: 'waiting_login', command: CONNECT_COMMAND };
  }
  if (facts.holdReason) return HOLD_ROWS[facts.holdReason](facts);
  if (facts.endingDiscardReason !== undefined) return { state: 'rejected', reason: facts.endingDiscardReason };
  if (facts.failure) return FAILURE_ROWS[facts.failure.reason](facts.failure);
  if (facts.hasUnsent) return { state: 'not_sent' };
  return { state: null };
}
