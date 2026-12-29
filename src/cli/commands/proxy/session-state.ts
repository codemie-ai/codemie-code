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
  storedLoginSignedIn?: boolean; // a login usable for the stored destination is signed in (undefined = not checked)
  heldOwner?: string; // the account a batch not held for the stored destination belongs to (its entry, else the record naming it)
  heldEnvironment?: string; // the environment an `earlier_destination` batch was held for (display text)
  heldProfile?: string; // a profile of this folder that connect can run on for that environment (SSO-backed, same login address)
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
// `proxy connect` with no target flag only lists the targets: a held batch whose destination is stored waits for a
// running proxy, which `proxy start` starts on the stored destination.
const START_COMMAND = 'codemie proxy start';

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

/**
 * Why held data waits and whose it is, in one sentence: restart, start and connect print only a finding's message and
 * command, so the cause, the account to sign in as and the retention all live here.
 */
export function ownerHoldMessage(owner: string, environmentUrl: string, retentionMs?: number): string {
  const retention = retentionText(retentionMs ?? DEFAULT_HELD_RETENTION_MS);
  return `no login for environment ${environmentUrl} is signed in as ${owner}, the destination's owner, so they wait for ${owner}'s sign-in and are dropped ${retention} after they were held`;
}

/**
 * Sessions held under `owner`'s own login that started them, once no login of it is signed in: the binding is that
 * login's fingerprint, so a new sign-in does not send them, and nothing else does.
 */
export function ownerLoginGoneMessage(count: number, owner: string, retentionMs?: number): string {
  const retention = retentionText(retentionMs ?? DEFAULT_HELD_RETENTION_MS);
  return `${count} background session(s) were held under ${owner}'s login that started them, which is no longer signed in: a new sign-in does not send them, and they are dropped ${retention} after they were held`;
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

/** `proxy connect` with the vendor flag of the agent that held a batch (left out for an agent connect has no flag for). */
function heldConnectBase(agentName: string | undefined): string {
  const flag = agentName === undefined ? undefined : CONNECT_FLAG_OF[agentName];
  return flag ? `${CONNECT_COMMAND} ${flag}` : CONNECT_COMMAND;
}

/** Whether two account names are the same account (owners are compared as {@link spoolSegment} keys them). */
const sameAccount = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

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

/** A batch held before any destination was saved, while the stored destination's login is signed in (or unchecked). */
function noDestinationVerdict(owner: string | undefined, retention: string): SessionVerdict {
  if (!owner) return { state: 'waiting_login', command: START_COMMAND };
  return {
    state: 'waiting_login',
    command: START_COMMAND,
    action: `held for ${owner}: the proxy sends it once it runs on ${owner}'s login; the command starts it, and it is deleted ${retention} after it was held otherwise`,
    owner,
  };
}

// The record names the destination, not who holds it: a launch's session proxy (sends it once its login is that
// destination's owner) or an earlier background destination (sends it only once restored). Both are said, with
// the sign-in, on every surface. Not counted as waiting for the current destination's login: it does not release it.
function otherDestinationVerdict(loginUrl: string, facts: SessionFacts, retention: string): SessionVerdict {
  const owner = facts.heldOwner;
  const signIn = loginRemedy(loginUrl);
  const whose = owner
    ? `held for ${owner}, another destination's owner: a running CodeMie launch of it sends it once signed in as ${owner}`
    : 'held for another destination: a running CodeMie launch of it sends it once signed in as its owner';
  // Signing in alone does not restore an earlier background destination: the step that does is named too.
  const restore = owner ? ` (${restoreStep(facts, owner).text})` : '';
  const how = `${whose}; the current background destination cannot, unless that destination is restored${restore}; deleted ${retention} after it was held otherwise`;
  return {
    state: 'not_sent',
    reason: 'other_destination',
    ...('command' in signIn ? { command: signIn.command, action: how } : { action: `${signIn.action}; ${how}` }),
    ...(owner && { owner }),
  };
}

/**
 * How `owner`'s earlier destination is restored: `proxy connect --profile` with a profile checked to reach it (without
 * --profile connect keeps the stored destination, and a guessed profile — the hook's, of another environment or not
 * SSO-backed — cannot), as a copyable `command` when the shell takes it; otherwise the same step in prose.
 */
function restoreStep(facts: SessionFacts, owner: string): { command?: string; text: string } {
  const base = heldConnectBase(facts.heldAgentName);
  const profileArg = facts.heldProfile === undefined ? undefined : shellArg(facts.heldProfile);
  if (profileArg !== undefined) {
    const command = `${base} --profile ${profileArg}`;
    return { command, text: `${ownerSignInReason(owner)} and run ${command}` };
  }
  const which = facts.heldProfile !== undefined ? `profile ${facts.heldProfile}` : `a profile signed in to ${facts.heldEnvironment ?? 'that environment'}`;
  return { text: `${ownerSignInReason(owner)} and run ${base} --profile with ${which}` };
}

// No login releases it, so it is not counted as waiting for one: only restoring that destination can send it.
function earlierDestinationVerdict(facts: SessionFacts, retention: string): SessionVerdict {
  const owner = facts.heldOwner;
  if (owner) {
    const dropped = `or it is deleted ${retention} after it was held`;
    const step = restoreStep(facts, owner);
    if (step.command !== undefined) {
      return {
        state: 'not_sent',
        reason: 'earlier_destination',
        command: step.command,
        action: `held for ${owner}: ${ownerSignInReason(owner)} and run the command, ${dropped}`,
        owner,
      };
    }
    const where = facts.heldEnvironment ? ` on ${facts.heldEnvironment}` : '';
    return { state: 'not_sent', reason: 'earlier_destination', action: `held for ${owner}${where}: ${step.text}, ${dropped}`, owner };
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
  // A batch held with no destination is sent by the daemon that owns the stored destination, to its project, as soon
  // as it runs on the owner's login (`owner-pending-replay.ts`): released by the same sign-in as the stored segment's.
  if (binding === 'stored_segment' && facts.storedLoginUrl) {
    return storedSegmentVerdict(facts.storedLoginUrl, facts.storedOwner, retention);
  }
  if (binding === 'no_destination' && facts.storedLoginUrl) {
    if (facts.storedLoginSignedIn === false) return storedSegmentVerdict(facts.storedLoginUrl, facts.storedOwner, retention);
    // The owner is signed in (or it was not checked): what is missing is a proxy running on that login, which
    // `proxy start` starts — the sign-in step would leave it stopped.
    return noDestinationVerdict(facts.storedOwner, retention);
  }
  if (binding === 'other_destination' && facts.otherLoginUrl) {
    return otherDestinationVerdict(facts.otherLoginUrl, facts, retention);
  }
  if (binding === 'earlier_destination' || binding === 'other_destination') return earlierDestinationVerdict(facts, retention);
  // A batch held under the login that stamped it is sent only by a proxy running on that very login: once the stored
  // destination is another account's, connect cannot release it, so it is not counted as waiting for a login.
  if (binding === 'other' && facts.heldOwner && facts.storedOwner && !sameAccount(facts.heldOwner, facts.storedOwner)) {
    const owner = facts.heldOwner;
    return {
      state: 'not_sent',
      reason: 'earlier_login',
      action: `held for ${owner}'s login: only a proxy running on that login sends it, not the current destination's; deleted ${retention} after it was held otherwise`,
      owner,
    };
  }
  // The destination owner's own login: a proxy running on that very login sends it (the binding is the login's
  // fingerprint, which a new sign-in replaces). With no usable login signed in it is gone, so no sign-in releases it and
  // it is not counted as waiting for one; otherwise `proxy start` starts the proxy that sends it.
  if (binding === 'other' && facts.heldOwner && facts.storedOwner) {
    const owner = facts.heldOwner;
    if (facts.storedLoginSignedIn === false) {
      return {
        state: 'not_sent',
        reason: 'earlier_login',
        action: `held for ${owner}'s login that started it, which is no longer signed in: a new sign-in does not send it; deleted ${retention} after it was held`,
        owner,
      };
    }
    return {
      state: 'waiting_login',
      command: START_COMMAND,
      action: `held for ${owner}'s login that started it: the proxy sends it while that login is still signed in, a new sign-in does not; the command starts it, and it is deleted ${retention} after it was held otherwise`,
      owner,
    };
  }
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
