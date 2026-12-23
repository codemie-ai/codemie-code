/**
 * Hold & Gate completeness logic for a spool session.
 *
 * Stream presence is derived from the spool files themselves (a non-empty file
 * means the stream was written, even once its cursor reached EOF), so the gate
 * decision is sticky in the same way the old `*Written` flags were.
 *
 * INVARIANT - OTEL-only sessions are NEVER forwarded, by design. This is what
 * implements the per-project allowlist on the daemon side: the hook process
 * does not forward hooks for untracked projects, so their sessions reach
 * the daemon as OTEL only (OTLP carries no cwd and cannot be filtered here).
 * A further exception is decided by the caller, not here (besides a valid evidence record, see the tick): a destination that tracks every session (an ingest sender
 * whose record is receiver-owned, project-scoped and consented; `Sender.tracksEverySession`) is a single-folder
 * connection whose receiver assigns owner and project, so there is no untracked project to filter out. `gateDecision`
 * stays pure and unchanged; the tick turns its `wait`/`skip` into `send` for that sender only (tick-processor.ts).
 * Never add any other path that sends OTEL-only data (for example an "otel-only-force"
 * mirroring `hooks-only-force`) without first adding daemon-side project
 * filtering, or data from untracked projects will be sent to the backend.
 */

import { hooksOnlyForwardAllowed, hooksOnlyWaitTicks } from './spool-config.js';
import { hooksGroupPresent, otelGroupPresent, type SpoolState } from './spool-state.js';
import type { SessionStatus } from './session-status.js';

export type GateDecision = 'send' | 'hooks-only-force' | 'wait' | 'skip' | 'noop';

/** How the tick that asks is running. Absent: a normal tick. */
export interface GateContext {
  /** The proxy's final flush on stop: no later tick of this proxy will come back to the session. */
  final?: boolean;
  /** The session's end event is in its hooks spool. */
  ended?: boolean;
}

/**
 * Case A (HOOKS and OTEL groups both present) -> 'send'
 * Case B (hooks only, OTEL not expected)      -> 'hooks-only-force' at once
 *        (hooks only, waited long enough)     -> 'hooks-only-force'
 *        (hooks only, ended, on the final flush) -> 'hooks-only-force' (no OTEL will come: no wait)
 *        (hooks only, OTEL expected, not waited enough) -> 'wait'
 *        (hooks only, forwarding disabled)    -> 'wait'
 * Case C (OTEL only, not waited enough)       -> 'wait'
 *        (OTEL only, waited long enough)      -> 'skip' (cursors advanced, never sent)
 * Case D (neither group)                      -> 'noop'
 *
 * Accepted: the OTEL expectation is read per tick. A session that first shows only non-OTEL hook
 * lines is forwarded at once; if a claude-code-otlp line arrives later, the later batches wait
 * on their own, so such a mixed session may be split but nothing is lost.
 *
 * The other no-wait route to a hooks-only forward is the sealed prefix, handled in tick-processor
 * before this gate (see `policy.sealed`).
 *
 * 'send' and 'hooks-only-force' are reachable ONLY with hooks data present.
 */
export function gateDecision(
  spool: SpoolState,
  status: SessionStatus,
  otelExpected: boolean,
  context: GateContext = {}
): GateDecision {
  const hooks = hooksGroupPresent(spool);
  const otel = otelGroupPresent(spool);

  if (hooks && otel) {
    return 'send';
  }

  if (!hooks && !otel) {
    return 'noop';
  }

  if (hooks) {
    const waited =
      !otelExpected || status.waitTicks >= hooksOnlyWaitTicks() || (context.final === true && context.ended === true);
    return waited && hooksOnlyForwardAllowed()
      ? 'hooks-only-force'
      : 'wait';
  }

  // OTEL only: wait for hooks, then skip. Never 'send' - see INVARIANT in the file header.
  return status.waitTicks >= hooksOnlyWaitTicks() ? 'skip' : 'wait';
}
