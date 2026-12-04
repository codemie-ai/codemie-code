import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { recordKey } from '@/agents/core/evidence/record-store.js';
import { isStopped } from '@/agents/core/evidence/stop-marker.js';
import { consentHoldReleaser } from './consent-hold-releaser.js';
import type { HoldReason } from './session-project.js';
import { readStatus } from './session-status.js';
import { listSessionIdsStrict, statusFile, withSpoolSegment } from './spool-paths.js';

/*
 * Releasing sessions the proxy holds locally once what held them is resolved (`codemie proxy analytics resend`; later
 * possibly every tick). One releaser per hold reason decides whether the cause is gone and removes it; sending stays
 * with the tick and the forwarder. A session held for a reason without a releaser is never touched, and a stopped
 * session is never released.
 */

export interface EvidenceIdentity {
  api_identity: string;
  owner_hash: string;
}

export interface HoldReleaseContext {
  sessionId: string;
  /** The session's evidence record key under `identity`. */
  key: string;
  identity: EvidenceIdentity;
}

/** `released`: the cause is gone, the next pass sends it; `kept`: still held (`detail` names why); `unavailable`: retry. */
export interface HoldReleaseVerdict {
  outcome: 'released' | 'kept' | 'unavailable';
  detail?: string;
}

/** A verdict `check` gives without writing, with the project and folder of the session's record when it can be read. */
export interface HoldReleaseCheck extends HoldReleaseVerdict {
  project?: string;
  folder?: string;
}

export interface HoldReleaser {
  reason: HoldReason;
  /** What `release` would decide, writing nothing; may run without the lock. May throw (reported as `unavailable`). */
  check(ctx: HoldReleaseContext): Promise<HoldReleaseCheck>;
  /** Called under the session's forward lock, never for a stopped session. May throw (reported as `unavailable`). */
  release(ctx: HoldReleaseContext): Promise<HoldReleaseVerdict>;
}

/** A verdict, or `stopped` (never released) / `busy` (a proxy pass held the session; retry). */
export type HoldReleaseOutcome = HoldReleaseVerdict['outcome'] | 'stopped' | 'busy';

export interface HoldReleaseResult {
  sessionId: string;
  reason: HoldReason;
  outcome: HoldReleaseOutcome;
  detail?: string;
  /** Dry run only: the project and folder of the session's evidence record, when it can be read under this account. */
  project?: string;
  folder?: string;
}

/** Filters of a release run. */
export interface HoldReleaseOptions {
  /** Only these hold reasons (default: every reason with a releaser). */
  reasons?: readonly HoldReason[];
  /** The signed-in login's destination segment, walked after the spool root (default: the root only). */
  segment?: string;
  /** Return the releasers' verdicts without releasing: no lock is taken and nothing is written. */
  dryRun?: boolean;
  /** Only these sessions (default: every held one). */
  sessionIds?: readonly string[];
}

const RELEASERS: readonly HoldReleaser[] = [consentHoldReleaser];

/** How long a release waits for a proxy pass that holds the session. */
const LOCK_BUDGET_MS = 5_000;

export function releasableHoldReasons(): HoldReason[] {
  return RELEASERS.map((r) => r.reason);
}

const selected = (sessionId: string, options: HoldReleaseOptions): boolean => !options.sessionIds || options.sessionIds.includes(sessionId);

function releaserFor(reason: string | undefined, options: HoldReleaseOptions): HoldReleaser | undefined {
  return RELEASERS.find((r) => r.reason === reason && (!options.reasons || options.reasons.includes(r.reason)));
}

/**
 * Releases one session when its hold has a releaser and the cause is gone. The caller holds the session's forward
 * lock (the tick does already; `releaseHeldSessions` takes it). Undefined when the session is not held for such a
 * reason. Never throws.
 */
export async function releaseHoldLocked(
  sessionId: string,
  identity: EvidenceIdentity,
  options: HoldReleaseOptions = {}
): Promise<HoldReleaseResult | undefined> {
  return decideHold(sessionId, identity, options, (releaser, ctx) => releaser.release(ctx));
}

/** What `releaseHoldLocked` would return, writing nothing: the releaser's `check`, with the record's project and folder. */
async function checkHold(sessionId: string, identity: EvidenceIdentity, options: HoldReleaseOptions): Promise<HoldReleaseResult | undefined> {
  return decideHold(sessionId, identity, options, (releaser, ctx) => releaser.check(ctx));
}

async function decideHold(
  sessionId: string,
  identity: EvidenceIdentity,
  options: HoldReleaseOptions,
  decide: (releaser: HoldReleaser, ctx: HoldReleaseContext) => Promise<HoldReleaseCheck>
): Promise<HoldReleaseResult | undefined> {
  const releaser = releaserFor((await readStatus(sessionId))?.holds?.session?.reason, options);
  if (!releaser) return undefined;
  const key = recordKey(identity.api_identity, identity.owner_hash, sessionId);
  try {
    if (await isStopped(key)) return { sessionId, reason: releaser.reason, outcome: 'stopped' };
    return { sessionId, reason: releaser.reason, ...(await decide(releaser, { sessionId, key, identity })) };
  } catch (err) {
    logger.debug('[hold-release] release failed', ...sanitizeLogArgs({ sessionId, reason: releaser.reason, error: err instanceof Error ? err.name : 'error' }));
    return { sessionId, reason: releaser.reason, outcome: 'unavailable' };
  }
}

/**
 * Every spooled session held for a reason with a releaser (only `sessionIds` when given), each released under its
 * forward lock so a proxy pass never decides on a half-changed session; a `dryRun` returns the verdicts instead and
 * writes nothing. Sessions not held for such a reason are left out of the result. Throws only when the spool directory
 * cannot be listed.
 */
export async function releaseHeldSessions(identity: EvidenceIdentity, options: HoldReleaseOptions = {}): Promise<HoldReleaseResult[]> {
  const results = await releaseListed(identity, options);
  if (options.segment) results.push(...(await withSpoolSegment(options.segment, () => releaseListed(identity, options))));
  return results;
}

/** `releaseHeldSessions` over the sessions of the current spool scope (the root, or a segment). */
async function releaseListed(identity: EvidenceIdentity, options: HoldReleaseOptions): Promise<HoldReleaseResult[]> {
  const results: HoldReleaseResult[] = [];
  for (const sessionId of await listSessionIdsStrict()) {
    if (!selected(sessionId, options)) continue;
    if (options.dryRun) {
      const checked = await checkHold(sessionId, identity, options);
      if (checked) results.push(checked);
      continue;
    }
    // Cheap pre-filter without the lock; the locked call reads the status again.
    const releaser = releaserFor((await readStatus(sessionId))?.holds?.session?.reason, options);
    if (!releaser) continue;
    const lock = await acquirePidLock(`${statusFile(sessionId)}.forward.lock`, { mode: 'wait', budgetMs: LOCK_BUDGET_MS });
    if (!lock) {
      results.push({ sessionId, reason: releaser.reason, outcome: 'busy' });
      continue;
    }
    try {
      const result = await releaseHoldLocked(sessionId, identity, options);
      if (result) results.push(result);
    } finally {
      await lock.release();
    }
  }
  return results;
}
