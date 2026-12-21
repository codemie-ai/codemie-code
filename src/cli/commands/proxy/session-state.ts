/**
 * The state of one queued session and the command that fixes it: the reason-to-state table `proxy analytics status`,
 * `proxy doctor` and the held totals share, and the shapes of the per-session lines (the `sessions` of `--json`).
 */
import { shellArg } from '@/utils/hint.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { CLAUDE_OTLP_FLAG, COPILOT_OTLP_FLAG } from './flag-list.js';
import type { StopReason } from '@/agents/core/evidence/stop-marker.js';
import type { DeliveryLossReason, HoldReason } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-project.js';

/** The states a queued session can be in; a session with nothing unsent has none. */
export type SessionStateId = 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent';

/** The binding of a held batch as the session lines classify it. */
export type PendingBinding = 'no_destination' | 'stored_segment' | 'other_destination' | 'earlier_destination' | 'other';

/** What is known about one queued session, the input of {@link sessionState}. */
export interface SessionFacts {
  /**
   * Where a held batch is bound: `other_destination` is another destination's segment whose destination the session's
   * record names (a session proxy's, or an earlier background destination's); `earlier_destination` is one no record names.
   */
  pending?: { binding: PendingBinding };
  holdReason?: HoldReason;
  stopCode?: StopReason; // undefined = marker unreadable
  endingDiscardReason?: string;
  failure?: { reason: DeliveryLossReason; detail?: string; nextAt?: number };
  hasUnsent: boolean;
  project: string | null;
  storedLoginUrl?: string;
  otherLoginUrl?: string; // the login address of an `other_destination` binding's environment
  heldRetentionMs?: number; // how long a held batch is kept before it is deleted
  storedOwner?: string; // the stored destination's owner (display text), for a `stored_segment` hold
  heldOwner?: string; // the owner an `earlier_destination` batch was held for, as its entry records it
  heldProfile?: string; // that entry's hook-time profile
  heldAgentName?: string; // the agent that held that entry
}

/** The state of one session with the command that fixes it, as {@link sessionState} answers it. */
export interface SessionVerdict {
  state: SessionStateId | null;
  reason?: string; // hold reason, stop code, HTTP code or backend text
  command?: string; // printed by status and doctor
  action?: string; // prose remedy, printed by status and doctor when no single command fixes it
  doctorDetail?: string; // printed by doctor only
  owner?: string; // the account a held batch belongs to, when known
}

/** One session line of status and doctor, and one element of `sessions` in `proxy analytics status --json`. */
export interface SessionLine {
  id: string;
  mode: 'project';
  project: string | null; // null = unknown
  environment: string | null;
  environmentIsCurrent?: true; // root session: the stored destination's
  lastDeliveryAt: string | null; // ISO time
  state: 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent' | null;
  reason?: string; // hold reason, stop code, HTTP code or backend text
  command?: string;
  action?: string; // prose remedy when no single command fixes it
  owner?: string; // the account a held batch belongs to, when known
}

/** What `projectSessionLines()` answers. `olderDaemon`: the running daemon is older than the CLI. */
export interface SessionReport {
  lines: SessionLine[];
  olderDaemon: boolean;
  /** Each line's doctor-only text (`SessionVerdict.doctorDetail`) by session id; kept beside `lines` so `--json` never carries it. */
  doctorDetails?: Record<string, string>;
  /** The sessions could not be read: `lines` is empty because of that, not because nothing is queued. */
  failed?: true;
}

/** How many lines are in each state; a state no line is in is absent, as is a line with no state. */
export function sessionCountsByState<S extends string>(lines: readonly { state: S | null }[]): Partial<Record<S, number>> {
  const counts: Partial<Record<S, number>> = {};
  for (const { state } of lines) {
    if (state) counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
}

const CONNECT_COMMAND = 'codemie proxy connect';
const CONSENT_COMMAND = 'codemie proxy analytics consent grant';
const RESEND_COMMAND = 'codemie proxy analytics resend';
const RESTART_COMMAND = 'codemie proxy restart';

/**
 * The work-consent fix, shared by the session lines, doctor's `On hold` row and `analytics health`. `text` carries the
 * resend step that follows a yes; `command` is the one literal command to run first. Typed structurally (the contract's
 * `Fix`), so this module imports nothing from the contract, which imports it.
 */
export const WORK_CONSENT_FIX: { readonly text: string; readonly command: string } = {
  text: `${CONSENT_COMMAND}, then ${RESEND_COMMAND} once a yes stands`,
  command: CONSENT_COMMAND,
};

/** Stop codes the backend (or its response) caused; any other code, or an unreadable marker, is a local stop. */
const BACKEND_STOP_CODES: readonly StopReason[] = ['contract_unsupported', 'consent_invalid', 'requires_session', 'response_unverified'];

/** A time (epoch ms) as an ISO string; `undefined` for a value outside the date range, as a damaged file may carry. */
export function isoTime(ms: number): string | undefined {
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/**
 * A retention window as whole hours (`24h`), else minutes (`90m`, a fraction to one decimal: `1.5m`), else under a
 * minute seconds (`15s`). The window's env knob takes fractional minutes, so a debug override is named as set.
 */
function retentionText(ms: number): string {
  const HOUR_MS = 3_600_000;
  const MINUTE_MS = 60_000;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  if (ms < MINUTE_MS) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return `${Math.round((ms / MINUTE_MS) * 10) / 10}m`;
}

/** The held-retention window when the caller names none: the spool's default, 24 hours. */
const DEFAULT_HELD_RETENTION_MS = 24 * 3_600_000;

/** Why held data waits, naming its owner: shared by restart, status and doctor (`they` = the held sessions). */
export function ownerHoldMessage(owner: string, retentionMs?: number): string {
  return `they belong to ${owner} and are dropped ${retentionText(retentionMs ?? DEFAULT_HELD_RETENTION_MS)} after they were held`;
}

/** The sign-in a batch held for `owner` needs. */
export function ownerSignInReason(owner: string): string {
  return `sign in as ${owner}`;
}

/** The vendor flag of `proxy connect` for the agent that held a batch; none for an agent it has no flag for. */
const CONNECT_FLAG_OF: Readonly<Record<string, string>> = {
  [CLAUDE_CODE_OTLP_AGENT_NAME]: CLAUDE_OTLP_FLAG,
  [COPILOT_CLI_OTLP_AGENT_NAME]: COPILOT_OTLP_FLAG,
  [COPILOT_CHAT_OTLP_AGENT_NAME]: COPILOT_OTLP_FLAG,
};

/** `proxy connect` for the agent and profile that held a batch; each part left out when unknown or not shell-safe. */
function heldConnectCommand(agentName: string | undefined, profile: string | undefined): string {
  const flag = agentName === undefined ? undefined : CONNECT_FLAG_OF[agentName];
  const profileArg = profile === undefined ? undefined : shellArg(profile);
  return [CONNECT_COMMAND, flag, profileArg !== undefined ? `--profile ${profileArg}` : undefined].filter(Boolean).join(' ');
}

type HoldRow = (facts: SessionFacts) => SessionVerdict;

const notSent = (reason: string, doctorDetail: string = reason): SessionVerdict => ({ state: 'not_sent', reason, doctorDetail });
const plainHold = (reason: HoldReason): HoldRow => () => notSent(reason);

/** One row per hold reason: the `Record` over `HoldReason` makes a reason without a row a compile error. */
const HOLD_ROWS: Record<HoldReason, HoldRow> = {
  // The resend step belongs to status and doctor alike, so it is part of the command, not a doctor-only detail.
  work_consent_required: () => ({
    state: 'waiting_consent',
    reason: 'work_consent_required',
    command: WORK_CONSENT_FIX.text,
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

type FailureRow = (failure: NonNullable<SessionFacts['failure']>) => SessionVerdict;

const retryRow: FailureRow = ({ reason, nextAt }) => {
  const next = nextAt === undefined ? undefined : isoTime(nextAt);
  return notSent(reason, next === undefined ? reason : `${reason}; next retry ${next}`);
};

const FAILURE_ROWS: Record<DeliveryLossReason, FailureRow> = {
  delivery_rejected: ({ reason, detail }) => ({ state: 'rejected', reason: detail ?? reason }),
  destination_unavailable: retryRow,
  destination_hold: retryRow,
  response_unverified: retryRow,
  delivery_failed: retryRow,
};

/**
 * The sign-in for a login address: the `codemie profile login` command, or — for an address this platform's shell
 * cannot take unchanged (`shellArg`) — the same step in prose, naming the address.
 */
export function loginRemedy(loginUrl: string): { command: string } | { action: string } {
  const arg = shellArg(loginUrl);
  return arg !== undefined
    ? { command: `codemie profile login --url ${arg}` }
    : { action: `sign in at ${loginUrl} with codemie profile login --url and that address` };
}

/** A `stored_segment` hold: the stored destination's sign-in, naming its owner when known. */
function storedSegmentVerdict(loginUrl: string, owner: string | undefined, retention: string): SessionVerdict {
  const signIn = loginRemedy(loginUrl);
  if (!owner) return { state: 'waiting_login', ...signIn };
  const held = `held for ${owner}: ${ownerSignInReason(owner)}; dropped ${retention} after it was held otherwise`;
  return {
    state: 'waiting_login',
    ...('command' in signIn ? { command: signIn.command, action: held } : { action: `${signIn.action}; ${held}` }),
    owner,
  };
}

// The record names the destination, not who holds it: a launch's session proxy (sends it once its login is that
// destination's owner) or an earlier background destination (sends it only once restored). Both are said, with
// the sign-in, on every surface. Not counted as waiting for the current destination's login: it does not release it.
function otherDestinationVerdict(loginUrl: string, retention: string): SessionVerdict {
  const signIn = loginRemedy(loginUrl);
  const how = `held for another destination: a running CodeMie launch of it sends it once signed in as its owner; the current background destination cannot, unless that destination is restored; deleted ${retention} after it was held otherwise`;
  return {
    state: 'not_sent',
    reason: 'other_destination',
    ...('command' in signIn ? { command: signIn.command, action: how } : { action: `${signIn.action}; ${how}` }),
  };
}

// No login releases it, so it is not counted as waiting for one: only restoring that destination can send it.
function earlierDestinationVerdict(facts: SessionFacts, retention: string): SessionVerdict {
  const owner = facts.heldOwner;
  if (owner) {
    return {
      state: 'not_sent',
      reason: 'earlier_destination',
      command: heldConnectCommand(facts.heldAgentName, facts.heldProfile),
      action: `held for ${owner}: ${ownerSignInReason(owner)} and run the command, or it is deleted ${retention} after it was held`,
      owner,
    };
  }
  return {
    state: 'not_sent',
    reason: 'earlier_destination',
    action: `held for an earlier account or destination: the current destination cannot send it; deleted ${retention} after it was held unless that account's destination is restored`,
  };
}

/** The verdict of a held batch, by its binding. */
function pendingVerdict(facts: SessionFacts, binding: PendingBinding): SessionVerdict {
  const retention = retentionText(facts.heldRetentionMs ?? DEFAULT_HELD_RETENTION_MS);
  if (binding === 'stored_segment' && facts.storedLoginUrl) {
    return storedSegmentVerdict(facts.storedLoginUrl, facts.storedOwner, retention);
  }
  if (binding === 'other_destination' && facts.otherLoginUrl) return otherDestinationVerdict(facts.otherLoginUrl, retention);
  if (binding === 'earlier_destination' || binding === 'other_destination') return earlierDestinationVerdict(facts, retention);
  return { state: 'waiting_login', command: CONNECT_COMMAND };
}

/**
 * One session's state and the command that fixes it. Pure; first matching row wins, in the order of the spec's table.
 * A hold or failure reason this build does not know (a status file written by another version) reads as not sent yet
 * with that reason.
 */
export function sessionState(facts: SessionFacts): SessionVerdict {
  if (facts.pending) return pendingVerdict(facts, facts.pending.binding);
  if (facts.holdReason) {
    const row: HoldRow | undefined = HOLD_ROWS[facts.holdReason];
    return row ? row(facts) : notSent(facts.holdReason);
  }
  if (facts.endingDiscardReason !== undefined) return { state: 'rejected', reason: facts.endingDiscardReason };
  if (facts.failure) {
    const row: FailureRow | undefined = FAILURE_ROWS[facts.failure.reason];
    return (row ?? retryRow)(facts.failure);
  }
  if (facts.hasUnsent) return { state: 'not_sent' };
  return { state: null };
}
