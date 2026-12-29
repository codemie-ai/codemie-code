import { logger } from '@/utils/logger.js';
import { extractRepository } from '@/utils/paths.js';
import { AnalyticsSourceError, CodeMieError } from '@/utils/errors.js';
import { boundedText, maskAndBoundFields, MAX_PROMPT_CHARS } from './otlp-field-limits.js';
import { AgentAdapterType, type CollectionPolicy, type OtlpAdapterDeps } from './types.js';
import { resolveRepoFields, type RepoFields } from './event-fields/repo-fields.js';
import { findReductionScope, resolveIdentityFields, resolveProjectAtCwd, type IdentityFields, type ProjectPolicy, type ReductionScope } from './event-fields/identity-fields.js';
import { resolveBranchStory } from './story-resolver.js';
import { PROJECT_UNRESOLVED, stampEvidence, type EvidenceInputs } from './evidence/stamp.js';
import { frozenProfileOf, isProxyOrigin, type EvidenceRecord } from './evidence/record-store.js';
import { enqueuePendingOwner, type PendingFields } from './evidence/owner-pending.js';
import { markOwnerlessSessionStart } from './evidence/ownerless-session.js';
import { clearUnresolvedStart, holdUnresolvedStart, readUnresolvedStart } from './evidence/unresolved-start.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { resolveEmailFromCredentials } from './identity-resolver.js';
import { reducePrompt } from './analytics-reduction.js';
import { reduceHookEvent } from './hook-event-keep-list.js';
import type { ConfirmedNames } from './confirmed-names.js';
import { isReductionOn } from '@/utils/analytics-reduction-setting.js';
import { isReducedSession, markReducedSession } from './reduced-session.js';
import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readSessionDestination } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-destination.js';
import { isSafeSessionId } from './session-id.js';
import { readsDaemonState } from './destination-source.js';

export type ForwardDecision<TBlockOutput = Record<string, unknown>> =
  | {
    decision: 'forward';
    payload: Record<string, unknown>[];
    /** SessionEnd only: resend the same built events once if the first attempt failed. */
    retryOnce?: boolean;
    /** Called exactly once, after the send attempt. Commits state only when accepted; always releases any lock the handler is holding. */
    finalize?: (accepted: boolean) => Promise<void>;
  }
  | { decision: 'block'; reason: string; hookSpecificOutput: TBlockOutput };

export interface OtlpHookContext {
  cwd: string;
  /** Only for prompt-submit style events; enables the marker/mention story tiers. */
  prompt?: string;
  /** Pins the analytics project per session (see `resolveAnalyticsProject`); omitted adapters get the unpinned, per-hook behavior. */
  sessionId?: string;
  /** Optional tool evidence, resolved with the context before the shared persistence step. */
  evidenceInputs?: EvidenceInputs;
  /**
   * Where this hook's analytics go (set by the base class): for a session-proxy hook the session's recorded destination
   * (no intake, no key: those stay with the sender). Absent, `null` or background: the sites read daemon state as before.
   */
  destination?: AnalyticsDestination | null;
}

/** Agent-independent fields resolved by the base class at hook time. */
type CommonFields = RepoFields & IdentityFields;

interface PreparedForward {
  events: Record<string, unknown>[];
  options?: Parameters<OtlpAdapterDeps['forwardOtlpEventsToSpool']>[2];
  /** A loss report never acknowledges source data, even if the transport accepts it. */
  failure?: string;
  /** The events are durably held for their login (owner not resolved yet): the hook batch counts as accepted. */
  pendingStored?: true;
  /**
   * The stamped record and its login, from which an undelivered batch can be held (see `holdsUntilDelivered`); `owner`:
   * that login's account, recorded with the hold for display only.
   */
  stamped?: { record: EvidenceRecord; fp: string; owner?: string };
  /** The batch carries this session's held start (`unresolved-start.ts`): released once the batch is accepted. */
  releasesHeldStart?: string;
  /** A session-proxy batch with no usable login: the session proxy holds `events` for the destination's owner. */
  ownerPending?: NonNullable<NonNullable<Parameters<OtlpAdapterDeps['forwardOtlpEventsToSpool']>[2]>['ownerPending']>;
}

/** Common fields an event may bring itself: its own non-empty value wins. All others are stamped. */
const OVERRIDABLE_FIELD_KEYS = ['git_branch', 'repo_remote', 'story_id', 'story_source'] as const;

/** Everything resolved once per hook invocation and shared by every event of that invocation. */
interface InvocationContext {
  cwd: string;
  /** Captured once, so the fallback timestamp is the same for every event and every retry. */
  hookTime: Date;
  commonFields: CommonFields;
  /** Whether analytics reduction applies to every event of this invocation; decided once per hook process. */
  reduced: boolean;
  agentFields: Record<string, unknown>;
}

const SCHEMA_VERSION = 2;

/**
 * Base class for adapters that ingest a coding tool's native hook events into the
 * analytics spool. Owns the fixed flow (parse, allowlist gate, daemon start, evaluate,
 * enrichment, spool forward); subclasses supply the tool-specific parts.
 *
 * The complete event is built here, in the short-lived hook process, because
 * the forwarder runs in a long-lived daemon whose environment (cwd, profile, credentials,
 * CLI version) is frozen at spawn time. The forwarder only transports it.
 */
export abstract class OtlpAgentAdapter<TInput = unknown, TBlockOutput = Record<string, unknown>> {
  abstract readonly name: string;
  /** Claude Code and Copilot adapters only: a native session's configured project wins over a shell CODEMIE_PROJECT. */
  protected readonly configuredProjectWins: boolean = false;
  /** Copilot adapters only (no CLAUDE_PROJECT_DIR): find config from the nearest `.codemie` up from the hook cwd. */
  protected readonly walkProjectFromCwd: boolean = false;
  private get projectPolicy(): ProjectPolicy {
    return { configuredWins: this.configuredProjectWins, walkFromCwd: this.walkProjectFromCwd };
  }
  readonly type = AgentAdapterType.OTLP;

  /** The policy of the `processOtlpEvent` call in progress. */
  private activePolicy?: CollectionPolicy;

  /** The collection policy of the hook being processed; only set inside `processOtlpEvent`. */
  protected get policy(): CollectionPolicy {
    if (!this.activePolicy) throw new CodeMieError(`[${this.name}] no collection policy outside processOtlpEvent`);
    return this.activePolicy;
  }

  /** The policy an `isTracked` gate asks whether every session is tracked; none outside `processOtlpEvent`. */
  protected get trackingPolicy(): Pick<CollectionPolicy, 'alwaysTracked'> | undefined {
    return this.activePolicy;
  }

  /** The destination of the `processOtlpEvent` call in progress. */
  private activeDestination: AnalyticsDestination | null = null;

  /** The destination of the hook being processed (`null`: none resolved, the background daemon's sites as before). */
  protected get destination(): AnalyticsDestination | null {
    return this.activeDestination;
  }

  public async processOtlpEvent(rawHookInput: string, deps: OtlpAdapterDeps): Promise<void> {
    this.activePolicy = deps.policy;
    this.activeDestination = deps.destination ?? null;
    try {
      await this.processWithPolicy(rawHookInput, deps);
    } finally {
      this.activePolicy = undefined;
      this.activeDestination = null;
    }
  }

  /**
   * The destination this hook's session goes to: a session-proxy session keeps the destination its session proxy
   * recorded when it first spooled the session (project, environment, owner); until that record exists, the current
   * launch's own. The hook only reads the record: the session proxy alone creates it, from its launch configuration.
   * Any other destination as resolved.
   */
  private async sessionDestination(sessionId: string | undefined): Promise<AnalyticsDestination | null> {
    const current = this.activeDestination;
    if (current?.source !== 'session-proxy' || !sessionId || !isSafeSessionId(sessionId)) return current;
    const recorded = await readSessionDestination(sessionId);
    return recorded ? { ...current, project: recorded.project, environmentUrl: recorded.environmentUrl, owner: recorded.owner } : current;
  }

  private async processWithPolicy(rawHookInput: string, deps: OtlpAdapterDeps): Promise<void> {
    const { ensureOtlpProxy, forwardOtlpEventsToSpool } = deps;
    // JSON.parse failures intentionally propagate to the caller.
    const hookInput = this.parseHookInput(rawHookInput);
    if (hookInput === null) {
      logger.debug(`[${this.name}] hook payload has an unknown shape, ignoring`);
      return;
    }
    // A do-not-send destination (a JWT launch) has nothing to collect: no gate, no transition check, no evaluation and
    // so no block, wait or output of theirs.
    if (this.activeDestination?.source === 'none') {
      logger.debug(`[${this.name}] analytics are not reported for this launch, ignoring hook event`);
      return;
    }
    this.activeDestination = await this.sessionDestination(this.sessionIdOf(hookInput));

    // INVARIANT - do not weaken. An untracked project must produce NO hooks data
    // in the daemon spool, must not start the daemon, and must not run the SSO
    // check. The daemon has no allowlist of its own. Its completeness gate
    // (`otlp-spool/completeness-gate.ts`) only sends sessions that have hooks
    // data, and skips sessions that only have OTEL data. Forwarding a hook event
    // for an untracked project would make the session sendable and leak its
    // data to the backend.
    if (!(await this.isTracked(hookInput))) {
      logger.debug(`[${this.name}] project not in analytics allowlist, ignoring hook event`);
      await this.policy.onUntracked(this.sessionIdOf(hookInput), await this.untrackedByFilter(hookInput), () => this.onUntrackedHook(hookInput));
      return;
    }

    // The background destination's lookup reads daemon state and stored credentials: only a tracked hook pays for it.
    if (!this.activeDestination && deps.resolveDestination) this.activeDestination = await deps.resolveDestination();

    // The policy decides whether the adapter's per-hook session transition check (stop markers, folder / consent /
    // generation changes) runs: the backend policy runs it and answers what it answered, a deferred decision included;
    // adapters without one continue.
    const transition = await this.policy.admit(this.sessionIdOf(hookInput), () => this.transitionGate(hookInput));
    if (transition === 'stop') return;

    try {
      try {
        const event = (hookInput as { hook_event_name?: unknown }).hook_event_name;
        // Only a hook bound for the background daemon starts it: a session proxy's intake is the launch's own.
        if (readsDaemonState(this.destination)) await ensureOtlpProxy(this.name, typeof event === 'string' ? event : undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[${this.name}] ensureOtlpProxy failed (non-blocking): ${message}`);
      }

      if (transition === 'retry-after-proxy-start' && (await this.transitionGate(hookInput)) !== 'continue') return;

      const decision = await this.evaluate(hookInput);
      if (decision.decision === 'block') {
        logger.error(`[${this.name}] Blocking prompt: ${decision.reason}`);
        this.emitBlock(decision);
        return;
      }

      // Commit-after-send: a handler with a cursor to protect (parse-state offsets) hands
      // back `finalize`, which persists its state only when `accepted` is true: the spool
      // took the batch, or it is durably in the owner-pending queue. This keeps the whole
      // invocation's events a single all-or-nothing unit: on failure nothing is committed,
      // so the next hook re-derives and re-sends the same events.
      let accepted = false;
      try {
        if (decision.payload.length === 0) {
          accepted = true; // nothing to send, nothing to lose
          return;
        }

        const context: OtlpHookContext = { ...(await this.extractHookContext(hookInput)), destination: this.destination };
        const batch = await this.prepareForward(context, decision, hookInput);
        // Every send carries the destination: a session-proxy batch goes to its intake, never to the daemon.
        const destination = this.destination;
        const forward: OtlpAdapterDeps['forwardOtlpEventsToSpool'] = destination
          ? (events, agentName, opts) => forwardOtlpEventsToSpool(events, agentName, { ...opts, destination })
          : forwardOtlpEventsToSpool;
        if (batch.pendingStored) {
          accepted = true; // durable: finalize commits any source cursor, a retry would only duplicate
        } else if (batch.ownerPending) {
          // Held by the session proxy for the destination's owner: accepted only when the proxy took it.
          accepted = await forward(batch.events, this.name, { ownerPending: batch.ownerPending });
          if (accepted) logger.warn(`[${this.name}] no login for this session's destination; ${batch.events.length} event(s) held by the session proxy for its owner`);
        } else if (batch.failure) {
          // Loss reporting is best-effort and never acknowledges source data.
          if (batch.options?.evidenceLoss) await forward(batch.events, this.name, batch.options).catch(() => false);
        } else {
          accepted = await this.deliver(forward, context, batch, decision.retryOnce === true, hookInput);
          if (accepted && batch.releasesHeldStart) await clearUnresolvedStart(batch.releasesHeldStart);
        }
        if (!accepted && this.requiresSpoolAcceptance(hookInput)) {
          // Only an intake that did not take the batch is the policy's to let through; evidence and scope failures block.
          if (!batch.failure && (this.policy.onBatchNotTaken?.() ?? 'block') === 'pass') {
            const eventType = this.resolveEventType(hookInput as Record<string, unknown>);
            logger.warn(`[${this.name}] the analytics intake did not take the ${eventType} event; it is dropped and the hook goes on. Run \`codemie proxy doctor\``);
          } else {
            throw new AnalyticsSourceError(batch.failure ?? 'Local analytics spool did not accept the hook event batch');
          }
        }
      } finally {
        try {
          await decision.finalize?.(accepted);
        } catch (err) {
          logger.warn(`[${this.name}] finalize failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      await this.onHookError(err, hookInput);
    }
  }

  /**
   * The transport step: one send, one retry when the handler asks for it (same prepared bytes and event IDs). A batch whose
   * loss would lose the whole session is held for the daemon only when every attempt was certainly not taken (no daemon state,
   * refused connection, or a 401 answered before any spool): one attempt that may have reached it (timeout, reset, other error
   * status) means it may already be spooled, so it is neither held nor replayed. A held batch counts as accepted.
   */
  private async deliver(
    forward: OtlpAdapterDeps['forwardOtlpEventsToSpool'],
    context: OtlpHookContext,
    batch: PreparedForward,
    retryOnce: boolean,
    hookInput: TInput
  ): Promise<boolean> {
    const hold = batch.stamped && this.holdsUntilDelivered(hookInput) ? batch.stamped : undefined;
    const undelivered = { value: false };
    const options = hold ? { ...batch.options, undelivered } : batch.options;
    let maybeReceived = false;
    const send = async (): Promise<boolean> => {
      undelivered.value = false;
      const ok = await (options ? forward(batch.events, this.name, options) : forward(batch.events, this.name));
      if (!ok && !undelivered.value) maybeReceived = true;
      return ok;
    };
    let accepted = await send();
    if (!accepted && retryOnce) accepted = await send();
    if (!accepted && hold && !maybeReceived) accepted = await this.holdUndelivered(context, batch.events, hold);
    return accepted;
  }

  /** Prepare data or a loss report before the single transport step; no source cursor is committed here. */
  private async prepareForward(
    context: OtlpHookContext,
    decision: Extract<ForwardDecision<TBlockOutput>, { decision: 'forward' }>,
    hookInput: TInput
  ): Promise<PreparedForward> {
    let record: EvidenceRecord | undefined;
    let stamped: PreparedForward['stamped'];
    let stampedCredentials: SSOAuth | undefined;
    if (context.evidenceInputs) {
      const stamp = await stampEvidence(context, context.evidenceInputs, this.projectPolicy);
      if (!stamp.ok) {
        if (stamp.pending && !readsDaemonState(context.destination)) {
          // A session-proxy batch is held by its session proxy, which binds it to the destination it recorded: the hook
          // posts the built events there (never to the queue itself) and the proxy of that owner stamps them later.
          const held = await this.ownerPendingBatch(context, decision.payload, stamp.pending, hookInput);
          if (held) return held;
        } else if (stamp.pending && (await this.holdForOwner(context, decision.payload, stamp.pending, hookInput))) {
          logger.warn(`[${this.name}] owner not resolved yet; ${decision.payload.length} event(s) held for this login`);
          return { events: [], pendingStored: true };
        }
        if (stamp.detail === PROJECT_UNRESOLVED && context.sessionId && this.holdsUntilDelivered(hookInput)) {
          // A fresh start with no record would leave every later hook a session of unknown scope: let the session make its
          // first record once the lookup works, and keep the start's events for that hook.
          await markOwnerlessSessionStart(context.sessionId);
          if (await this.holdUnresolvedStart(context, decision.payload, hookInput)) {
            logger.warn(`[${this.name}] analytics project not resolved yet; ${decision.payload.length} session-start event(s) held until it is`);
            return { events: [], pendingStored: true };
          }
        }
        logger.warn(`[${this.name}] evidence record unavailable (${stamp.reason}${stamp.detail ? `: ${stamp.detail}` : ''}); event not enqueued`);
        return {
          events: [],
          options: !decision.finalize && context.sessionId
            ? { evidenceLoss: { sessionId: context.sessionId, reason: stamp.reason, events: decision.payload.length } }
            : undefined,
          failure: 'Evidence record unavailable; hook event not enqueued',
        };
      }
      record = stamp.record;
      const owner = resolveEmailFromCredentials(stamp.credentials);
      stamped = { record: stamp.record, fp: stamp.fp, ...(owner && { owner }) };
      // Only the fresh-start recovery names its events from the stamping login: it resolved that login without daemon state, which the
      // event identity lookup (daemon state only) would not find. Every other hook keeps resolving identity as before.
      if (context.evidenceInputs.recoverWithoutDaemon === true) stampedCredentials = stamp.credentials;
      if ((await this.recordGate(context, record)) === 'stop') return { events: [], failure: 'Session scope check stopped publication; hook event not enqueued' };
    }
    const [commonFields, agentFields] = await Promise.all([
      this.resolveCommonFields(context, record, stampedCredentials),
      this.resolveAgentFields(hookInput),
    ]);
    const invocation: InvocationContext = { cwd: context.cwd, hookTime: new Date(), commonFields, agentFields, reduced: await this.decideReduction(context.cwd, context.sessionId) };
    const events = decision.payload.map((hookEvent) => this.buildEvent(hookEvent, invocation));
    const heldStart = record ? await this.heldStartEvents(context, record, invocation.reduced, stampedCredentials) : [];
    return {
      events: [...heldStart, ...events],
      options: record ? { evidenceV: 1 } : undefined,
      stamped,
      ...(heldStart.length > 0 && record ? { releasesHeldStart: record.session_id } : {}),
    };
  }

  /** Keeps a fresh start's events, masked and bounded, until the session's analytics project resolves. `true` when on disk. */
  private async holdUnresolvedStart(context: OtlpHookContext, payload: Record<string, unknown>[], hookInput: TInput): Promise<boolean> {
    try {
      return await holdUnresolvedStart(context.sessionId ?? '', {
        agent: this.name,
        cwd: context.cwd,
        hookTime: new Date().toISOString(),
        agentFields: await this.resolveAgentFields(hookInput),
        payload: payload.map((hookEvent) => this.limitPayload(hookEvent)),
      });
    } catch (error) {
      logger.debug(`[${this.name}] holding the session start failed: ${error instanceof Error ? error.name : 'error'}`);
      return false;
    }
  }

  /**
   * The held start of the session that just got its record, built as at its own hook (folder, hook time, agent fields) with
   * the record's identity: sent ahead of this hook's events. None when nothing is held.
   */
  private async heldStartEvents(
    context: OtlpHookContext,
    record: EvidenceRecord,
    reducedNow: boolean,
    stampedCredentials?: SSOAuth
  ): Promise<Record<string, unknown>[]> {
    const held = await readUnresolvedStart(record.session_id, this.name);
    if (!held) return [];
    const hookTime = new Date(held.hookTime);
    const commonFields = await this.resolveCommonFields({ cwd: held.cwd, sessionId: context.sessionId, destination: context.destination }, record, stampedCredentials);
    const invocation: InvocationContext = {
      cwd: held.cwd,
      hookTime: Number.isNaN(hookTime.getTime()) ? new Date() : hookTime,
      commonFields,
      agentFields: held.agentFields,
      // Reduced when the releasing hook is, or when the start's own folder opted in: the held events never leave unreduced.
      reduced: reducedNow || (await this.decideReduction(held.cwd, context.sessionId)),
    };
    return held.payload.map((hookEvent) => this.buildEvent(hookEvent, invocation));
  }

  /**
   * Profile to resolve the folder's project with: the one an already-recorded session froze (so an active-profile switch
   * is not read as a folder move), else the current one (a fresh session freezes it at replay).
   */
  private async scopeProfile(fields: { session_id: string; api_identity: string; profile?: string }): Promise<string | undefined> {
    const frozen = await frozenProfileOf(fields.session_id, fields.api_identity);
    return frozen === 'not-recorded' ? fields.profile : frozen.profile;
  }

  /**
   * `project_at_cwd` of an owner-pending entry: a proxy-origin session's own project (its folder is never compared,
   * so replay passes on every daemon version), else the project the hook's folder resolves to.
   */
  private async projectAtCwdFor(fields: PendingFields, cwd: string, profile: string | undefined): Promise<string> {
    return isProxyOrigin(fields)
      ? (fields.project ?? '')
      : resolveProjectAtCwd(cwd, profile, this.projectPolicy);
  }

  /**
   * The batch of a session-proxy hook with no usable login: the events built as a stamped hook would build them
   * (hook-time facts, provisional identity) with the facts their later stamp needs. Undefined when they cannot be built.
   */
  private async ownerPendingBatch(
    context: OtlpHookContext,
    payload: Record<string, unknown>[],
    pending: NonNullable<Extract<Awaited<ReturnType<typeof stampEvidence>>, { ok: false }>['pending']>,
    hookInput: TInput
  ): Promise<PreparedForward | undefined> {
    try {
      const now = Date.now();
      const provisional: EvidenceRecord = { schema: 1, ...pending.fields, owner_hash: '', created: now, last_used: now };
      const [commonFields, agentFields] = await Promise.all([this.resolveCommonFields(context, provisional), this.resolveAgentFields(hookInput)]);
      const invocation: InvocationContext = { cwd: context.cwd, hookTime: new Date(now), commonFields, agentFields, reduced: await this.decideReduction(context.cwd, context.sessionId) };
      return {
        events: payload.map((hookEvent) => this.buildEvent(hookEvent, invocation)),
        ownerPending: {
          fields: pending.fields,
          cwd: context.cwd,
          project_at_cwd: await this.projectAtCwdFor(pending.fields, context.cwd, await this.scopeProfile(pending.fields)),
        },
      };
    } catch (error) {
      logger.debug(`[${this.name}] building events to hold for the destination owner failed: ${error instanceof Error ? error.name : 'error'}`);
      return undefined;
    }
  }

  /**
   * Builds the events exactly as a stamped hook would (hook-time facts) and parks them for the login that could not name its owner.
   * Identity fields are rewritten at replay from the verified login; nothing here is sent.
   */
  private async holdForOwner(
    context: OtlpHookContext,
    payload: Record<string, unknown>[],
    pending: NonNullable<Extract<Awaited<ReturnType<typeof stampEvidence>>, { ok: false }>['pending']>,
    hookInput: TInput
  ): Promise<boolean> {
    try {
      const now = Date.now();
      const provisional: EvidenceRecord = { schema: 1, ...pending.fields, owner_hash: '', created: now, last_used: now };
      const [commonFields, agentFields] = await Promise.all([this.resolveCommonFields(context, provisional), this.resolveAgentFields(hookInput)]);
      const invocation: InvocationContext = { cwd: context.cwd, hookTime: new Date(now), commonFields, agentFields, reduced: await this.decideReduction(context.cwd, context.sessionId) };
      return await enqueuePendingOwner({
        fp: pending.fp,
        agentName: this.name,
        api_identity: pending.fields.api_identity,
        session_id: pending.fields.session_id,
        fields: pending.fields,
        ...(pending.owner && { owner: pending.owner }),
        cwd: context.cwd,
        project_at_cwd: await this.projectAtCwdFor(pending.fields, context.cwd, await this.scopeProfile(pending.fields)),
        events: payload.map((hookEvent) => this.buildEvent(hookEvent, invocation)),
      }, now);
    } catch (error) {
      logger.debug(`[${this.name}] holding events for owner failed: ${error instanceof Error ? error.name : 'error'}`);
      return false;
    }
  }

  /**
   * Parks the already-built events (same ids, hook-time facts) in the owner-pending queue, bound to the login that
   * stamped them; the daemon appends them to the spool once it runs and checks the session's scope again at that point.
   * `true` only when they are durably on disk.
   */
  private async holdUndelivered(
    context: OtlpHookContext,
    events: Record<string, unknown>[],
    { record, fp, owner }: NonNullable<PreparedForward['stamped']>
  ): Promise<boolean> {
    try {
      const { schema: _schema, owner_hash: _owner, created: _created, last_used: _lastUsed, ...fields }: EvidenceRecord = record;
      const held: PendingFields = fields;
      const ok = await enqueuePendingOwner({
        fp,
        agentName: this.name,
        api_identity: held.api_identity,
        session_id: held.session_id,
        fields: held,
        ...(owner && { owner }),
        cwd: context.cwd,
        project_at_cwd: await this.projectAtCwdFor(held, context.cwd, held.profile),
        undelivered: true,
        events,
      });
      if (ok) logger.warn(`[${this.name}] daemon did not take the batch (not reachable or not signed in); ${events.length} event(s) held until it is ready`);
      else logger.warn(`[${this.name}] daemon did not take the batch and the ${events.length} event(s) could not be held (queue unavailable or full)`);
      return ok;
    } catch (error) {
      logger.debug(`[${this.name}] holding undelivered events failed: ${error instanceof Error ? error.name : 'error'}`);
      return false;
    }
  }

  /**
   * Events of this hook whose loss would lose the whole session (its start): when the daemon is certainly unreachable
   * they are held for it instead of dropped. Other events keep commit-after-send. Default: none.
   */
  protected holdsUntilDelivered(_input: TInput): boolean {
    return false;
  }

  /**
   * Claude Code hook protocol: a blocking decision is returned as JSON on stdout.
   * A subclass whose tool uses a different block protocol (e.g. Copilot's
   * `{"continue": false}` / `{"modifiedTransformedPrompt": ...}` / `{"permissionDecision": "deny"}`)
   * overrides this instead of changing the shared flow above.
   */
  protected emitBlock(decision: Extract<ForwardDecision<TBlockOutput>, { decision: 'block' }>): void {
    console.log(JSON.stringify(decision));
  }

  /**
   * Called when `evaluate` or the forward/finalize step throws (e.g. an enforced event whose
   * spool write was rejected). A daemon-start failure from `ensureOtlpProxy` is logged and
   * does not reach here. `input` is the already-parsed, already-tracked hook input,
   * so a subclass can tell an enforcement event (which must still produce its host's
   * block/replacement output on an internal failure) from one where logging and swallowing
   * the error is enough. Default rethrows, so Claude's existing behavior (the error propagates
   * to the hook command's own catch-all) is unchanged.
   */
  protected async onHookError(err: unknown, _input: TInput): Promise<void> {
    throw err;
  }

  /** A deferred decision is checked once after the proxy start attempt and must allow the hook before any spool write. */
  protected async transitionGate(_input: TInput): Promise<'continue' | 'stop' | 'retry-after-proxy-start'> {
    return 'continue';
  }

  /** Runs on the record the stamp returned, before anything is built or spooled. `stop`: nothing is spooled for this hook. */
  protected async recordGate(_context: OtlpHookContext, _record: EvidenceRecord): Promise<'continue' | 'stop'> {
    return 'continue';
  }

  /** Optional host-specific response when a recognized hook cannot be tracked. */
  protected async onUntrackedHook(_input: TInput): Promise<void> {}

  /**
   * Called after `isTracked` answered false: whether the developer's own filters (off, excluded, out of scope) left the
   * hook out. An adapter without such filters answers false.
   */
  protected async untrackedByFilter(_input: TInput): Promise<boolean> {
    return false;
  }

  /** The session id this adapter's events carry for the hook; none for an adapter that does not name one. */
  protected sessionIdOf(_input: TInput): string | undefined {
    return undefined;
  }

  /** Enforcement adapters opt in; other adapters retain commit-after-send retry behavior. */
  protected requiresSpoolAcceptance(_input: TInput): boolean {
    return false;
  }

  /** Returns null to ignore a payload of an unknown shape. May throw on malformed JSON. */
  protected abstract parseHookInput(raw: string): TInput | null;
  protected abstract extractHookContext(input: TInput): OtlpHookContext | Promise<OtlpHookContext>;
  /** Allowlist gate; evaluated before the daemon is started. */
  protected abstract isTracked(input: TInput): Promise<boolean>;
  protected abstract evaluate(input: TInput): Promise<ForwardDecision<TBlockOutput>>;
  /** Agent-owned fields (platform, version, entrypoint, ...); override everything else. */
  protected abstract resolveAgentFields(input: TInput): Promise<Record<string, unknown>>;
  /** `type` of a native event that does not carry an explicit one. */
  protected abstract resolveEventType(event: Record<string, unknown>): string;
  /** `options.reduced`: the invocation reduces its events, so a content-hashed id must be keyed. */
  protected abstract buildEventId(
    event: Record<string, unknown>,
    payload: Record<string, unknown>,
    timestamp: string,
    options?: { reduced: boolean }
  ): string;

  /**
   * Whether this hook invocation reduces its events: the global setting, the project found from the session pin
   * (`CLAUDE_PROJECT_DIR`) or the project found from the hook-time cwd. Never `ConfigLoader.load`. The setting
   * itself reads fail-closed (unreadable is on); a project walk that fails falls back to the start dir. Sticky per session:
   * once a hook of the session reduced, every later one does too, so a cwd that leaves the project cannot turn it off.
   */
  private async decideReduction(cwd: string, sessionId: string | undefined): Promise<boolean> {
    const scopeOf = async (start: string | undefined): Promise<ReductionScope> => {
      if (!start) return { configDirs: [], projectUnknown: false };
      try {
        return await findReductionScope(start);
      } catch (error) {
        logger.debug(`[${this.name}] project lookup for the reduction setting failed (${error instanceof Error ? error.name : 'error'})`);
        return { configDirs: [start], projectUnknown: false };
      }
    };
    const [pinned, atCwd] = await Promise.all([scopeOf(process.env['CLAUDE_PROJECT_DIR']?.trim()), scopeOf(cwd)]);
    const on = await isReductionOn({
      configDirs: [...pinned.configDirs, ...atCwd.configDirs],
      projectUnknown: pinned.projectUnknown || atCwd.projectUnknown
    });
    if (!sessionId) return on;
    if (on) {
      await markReducedSession(this.name, sessionId);
      return true;
    }
    return await isReducedSession(this.name, sessionId);
  }

  /**
   * The reduced `prompt_body` of an event, from the raw prompt: the auto marker, or command name plus ticket and MR
   * refs and a fixed phrase. `''` when the event carries no prompt. An adapter overrides to pick its own raw text or command.
   */
  protected reducePromptBody(hookEvent: Record<string, unknown>): string {
    const prompt = hookEvent['prompt'];
    if (typeof prompt !== 'string' || prompt === '') {
      return '';
    }
    const command = hookEvent['command_name'];
    // An adapter that found no command says so (''), so the reducer never reads a path's first word as one.
    return reducePrompt(prompt, { commandName: typeof command === 'string' ? command : '', sessionId: String(hookEvent['session_id'] ?? '') });
  }

  /** Assembles the final event: masked and truncated hook fields plus the common and agent fields, all at the top level. */
  private buildEvent(hookEvent: Record<string, unknown>, ctx: InvocationContext): Record<string, unknown> {
    const limited = this.limitPayload(hookEvent);
    const explicitType = hookEvent['type'];
    // Reduced from the raw prompt before the 200-character cut, then masked and bounded like any prompt.
    const promptBody = ctx.reduced
      ? boundedText(maskAndBoundFields({ prompt: this.reducePromptBody(hookEvent) })['prompt'], MAX_PROMPT_CHARS)
      : boundedText(limited['prompt'], MAX_PROMPT_CHARS);

    const event: Record<string, unknown> = {
      ...this.mergeCommonFields(limited, ctx.commonFields),
      ...ctx.agentFields,
      type: typeof explicitType === 'string' && explicitType.length > 0 ? explicitType : this.resolveEventType(hookEvent),
      session_id: String(hookEvent['session_id'] ?? ''),
      timestamp: this.resolveEventTimestamp(hookEvent['timestamp'], ctx.hookTime),
      cwd: extractRepository(ctx.cwd),
      prompt_body: promptBody,
      schema_version: SCHEMA_VERSION,
    };
    // The one event_id call site: over the pre-reduction payload.
    event['event_id'] = this.buildEventId(event, limited, String(event['timestamp']), { reduced: ctx.reduced });
    return ctx.reduced ? this.reduceEvent(event, this.confirmedNames(event['type'], hookEvent)) : event;
  }

  /** Last step with reduction on: stamp the decision, then reduce the event as every other producer does. */
  private reduceEvent(event: Record<string, unknown>, confirmed?: ConfirmedNames): Record<string, unknown> {
    return reduceHookEvent({ ...event, analytics_reduction: true }, confirmed);
  }

  /**
   * The skill and agent names of an event the subclass can prove real, so reduction keeps them even with a space in
   * them. `type` is the resolved wire type, `hookEvent` the payload as the subclass returned it. Default: none.
   */
  protected confirmedNames(_type: unknown, _hookEvent: Record<string, unknown>): ConfirmedNames | undefined {
    return undefined;
  }

  /**
   * Fields a subclass never forwards (e.g. unbounded, unused ones). Removed before masking
   * and truncation, so they never reach the spool. Default: none.
   */
  protected droppedFields(_hookEvent: Record<string, unknown>): readonly string[] {
    return [];
  }

  /**
   * Masks secrets in every field, then truncates the free-text fields: `prompt` and the
   * tool fields (mask first, so a secret straddling a cut is never half-shown). An incoming `raw` is dropped so it cannot bypass the limits.
   */
  private limitPayload(hookEvent: Record<string, unknown>): Record<string, unknown> {
    const dropped = new Set(this.droppedFields(hookEvent));
    const unmasked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(hookEvent)) {
      if (!dropped.has(key) && key !== 'raw') {
        unmasked[key] = value;
      }
    }
    const effort = unmasked['effort'];
    if (typeof effort === 'object' && effort !== null && !Array.isArray(effort)) {
      const level: unknown = Reflect.get(effort, 'level');
      if (typeof level === 'string') {
        unmasked['effort'] = level;
      } else {
        delete unmasked['effort'];
      }
    }
    return maskAndBoundFields(unmasked);
  }

  /**
   * The event's own timestamp (e.g. the transcript line time on `agent.usage.request`) wins
   * over hook time. Falls back when the event has none or an unparseable one.
   */
  private resolveEventTimestamp(eventTimestamp: unknown, hookTime: Date): string {
    if (typeof eventTimestamp === 'string' && eventTimestamp.length > 0) {
      const parsed = new Date(eventTimestamp);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString();
      }
    }
    return hookTime.toISOString();
  }

  private async resolveCommonFields(context: OtlpHookContext, record?: EvidenceRecord, stampedCredentials?: SSOAuth): Promise<CommonFields> {
    // A collection that names every event's project answers here, before any lookup of the chain.
    const eventProject = this.activePolicy?.eventProject?.();
    const [repoFields, identityFields] = await Promise.all([
      resolveRepoFields(context),
      resolveIdentityFields(context, record, this.projectPolicy, stampedCredentials, eventProject),
    ]);
    return { ...repoFields, ...identityFields };
  }

  /** Stamps the common fields; for the overridable ones a hook event's own non-empty string value wins. */
  private mergeCommonFields(hookEvent: Record<string, unknown>, commonFields: CommonFields): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...hookEvent, ...commonFields };
    for (const key of OVERRIDABLE_FIELD_KEYS) {
      const own = hookEvent[key];
      if (typeof own === 'string' && own.length > 0) {
        merged[key] = own;
      }
    }

    // An event can carry its own git_branch (e.g. agent.usage.request's transcript-line branch),
    // which lags the hook-time branch whenever the branch changes mid-turn — a hook fires once
    // per turn, on the branch current *at that time*, but an event inside the same payload can
    // describe something that happened earlier, on a different branch. The
    // explicit/marker/mention story tiers are not branch-scoped, so only the branch tier (or "no
    // story resolved") is worth re-deriving here, and only for the event's own branch.
    const ownBranch = merged['git_branch'];
    if (
      (commonFields.story_source === 'branch' || commonFields.story_source === '') &&
      typeof ownBranch === 'string' &&
      ownBranch.length > 0 &&
      ownBranch !== commonFields.git_branch
    ) {
      const rebased = resolveBranchStory(ownBranch);
      merged['story_id'] = rebased?.storyId ?? '';
      merged['story_source'] = rebased?.storySource ?? '';
    }

    return merged;
  }
}
