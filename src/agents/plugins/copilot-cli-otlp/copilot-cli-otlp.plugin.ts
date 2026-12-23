import { createHash } from 'node:crypto';
import { keyedDigest } from '@/agents/core/analytics-event-key.js';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { OtlpAgentAdapter, type OtlpHookContext } from '@/agents/core/OtlpAgentAdapter.js';
import type { ConfirmedNames } from '@/agents/core/confirmed-names.js';
import { copilotCliConfirmedNames } from './copilot-cli-otlp.confirmed-names.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { whereToLook } from '@/agents/core/copilot-where-to-look.js';
import { ensureCodeMieSsoAuth, type AuthGateResult } from '@/providers/plugins/sso/sso.auth-gate.js';
import { describeLogin, type DetachedLoginOutcome } from '@/providers/plugins/sso/sso.detached-login.js';
import { resolveHookAuthProfile } from '@/agents/core/hook-auth-profile.js';
import { maskSecretsInText } from '@/utils/security.js';
import { logger } from '@/utils/logger.js';
import { detectGitBranch } from '@/utils/processes.js';
import { COPILOT_FILTER_REASONS, evaluateCopilotAnalyticsGate, type CopilotAnalyticsGateReason } from '@/agents/core/copilot-analytics-gate.js';
import { getCopilotSessionStateRoot } from '@/agents/plugins/copilot-cli/copilot-cli.paths.js';
import type { CopilotSessionStartData } from '@/agents/plugins/copilot-cli/copilot-cli-event-types.js';
import { extractSlashCommand, normalizeUserPrompt, PINNED_NATIVE_SESSION_ENV, resolveCopilotAgentKey } from '@/agents/plugins/copilot-cli/copilot-cli.constants.js';
import { readWorkspaceManifest } from '@/agents/plugins/copilot-cli/copilot-cli.workspace.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { readRecord, recordKey } from '@/agents/core/evidence/record-store.js';
import { isStopped, writeStop } from '@/agents/core/evidence/stop-marker.js';
import { currentGeneration, scopeViolation } from '@/agents/core/evidence/session-scope.js';
import { hasPendingOwnerSession } from '@/agents/core/evidence/owner-pending.js';
import { isDaemonAlive, readState } from '@/cli/commands/proxy/daemon-manager.js';
import { readsDaemonState } from '@/agents/core/destination-source.js';
import { isRestartableState } from '@/cli/commands/proxy/otlp-cold-start.js';
import { resolveProjectAtCwd } from '@/agents/core/event-fields/identity-fields.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from './copilot-cli-otlp.constants.js';
import { copilotEvidenceInputs, copilotRouteProof, isFreshStart, isKnownSession } from './copilot-cli-otlp.evidence.js';
import { buildStopPass, type StopPass } from './copilot-cli-otlp.stop-pass.js';
import { TOOL_STATE_BUDGET_MS, readSessionState, resolveRootSessionId, sweepStaleStateFiles, updateSessionState } from './copilot-cli-otlp.state.js';
import { recordOpenStarts, resolveEndToolUseId } from './copilot-cli-otlp.tool-correlation.js';
import { buildToolEvent, extractEndCall, extractStartCalls } from './copilot-cli-otlp.tool-payload.js';
import { type CliBlockOutput, type CliForwardDecision, type CopilotCliHookInput, isCopilotCliHookInput } from './copilot-cli-otlp.types.js';

/**
 * A session is managed when CodeMie launched it: its id is the pinned one, or the launch could not pin
 * (`--resume`/`--continue`) while CODEMIE_SESSION_ID is set. A native `copilot` started inside a
 * managed shell has its own id that differs from the pinned one.
 */
function isManagedSession(sessionId: string): boolean {
  if (!process.env.CODEMIE_SESSION_ID) return false;
  const pinned = process.env[PINNED_NATIVE_SESSION_ENV];
  return pinned ? pinned === sessionId : true;
}

const HEAD_READ_BYTES = 64 * 1024;

/** `session.start` data from a bounded head-read of a session's `events.jsonl`. */
function readSessionStart(eventsPath: string): CopilotSessionStartData | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(eventsPath, 'r');
    const buffer = Buffer.alloc(HEAD_READ_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_READ_BYTES, 0);
    for (const line of buffer.subarray(0, read).toString('utf-8').split('\n')) {
      try {
        const event = JSON.parse(line) as { type?: string; data?: CopilotSessionStartData };
        if (event.type === 'session.start') return event.data;
      } catch {
        // Partial or non-JSON line.
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const HOOK_EVENT_TYPE_MAP: Record<string, string> = {
  sessionStart: 'agent.session.start',
  sessionEnd: 'agent.session.end',
  userPromptTransformed: 'agent.prompt.submit',
  preToolUse: 'agent.tool.start',
  postToolUse: 'agent.tool.end',
  postToolUseFailure: 'agent.tool.error',
  agentStop: 'agent.session.stop',
  subagentStart: 'agent.subagent.start',
  subagentStop: 'agent.subagent.stop',
  errorOccurred: 'agent.turn.error',
  preCompact: 'agent.session.compact',
  notification: 'agent.notification',
};

/** Enforcement points: replace the prompt, deny the tool. */
const ENFORCED_EVENTS = new Set(['userPromptTransformed', 'preToolUse']);

const FREE_TEXT_MAX_CHARS = 300;

/** The user's own prompt text: the desktop app's internal preamble removed; undefined when nothing remains. */
function userPrompt(prompt: string | undefined, transformed?: string): string | undefined {
  if (typeof prompt !== 'string') return undefined;
  const text = normalizeUserPrompt(prompt, transformed);
  return text.length > 0 ? text : undefined;
}

export class CopilotCliOtlpPlugin extends OtlpAgentAdapter<CopilotCliHookInput, CliBlockOutput> {
  public readonly name = COPILOT_CLI_OTLP_AGENT_NAME;
  protected override readonly configuredProjectWins = true;
  protected override readonly walkProjectFromCwd = true;

  protected parseHookInput(raw: string): CopilotCliHookInput | null {
    const parsed: unknown = JSON.parse(raw);
    if (!isCopilotCliHookInput(parsed)) return null;
    // A sub-agent's hooks carry its own id as sessionId; attribute them to the root session.
    const rootId = resolveRootSessionId(parsed.sessionId);
    if (rootId !== parsed.sessionId) {
      parsed.agentId ??= parsed.sessionId;
      parsed.sessionId = rootId;
    }
    return parsed;
  }

  protected async extractHookContext(input: CopilotCliHookInput): Promise<OtlpHookContext> {
    const prompt = input.codemieEventName === 'userPromptTransformed' ? userPrompt(input.prompt, input.transformedPrompt) : undefined;
    const evidenceInputs = await copilotEvidenceInputs({
      sessionId: input.sessionId,
      managed: isManagedSession(input.sessionId),
      pinned: process.env[PINNED_NATIVE_SESSION_ENV] === input.sessionId,
      freshStart: isFreshStart(input.codemieEventName, input.source),
    });
    // Only a CodeMie-proven session is recorded; every other session keeps the unrecorded path. Both pin the session's project.
    return evidenceInputs ? { cwd: input.cwd, prompt, sessionId: input.sessionId, evidenceInputs } : { cwd: input.cwd, prompt, sessionId: input.sessionId };
  }

  /**
   * A recorded session stops spooling when its stop marker exists or its project/generation no longer matches the record (same rule as
   * Claude's gate). Unrecorded sessions are untouched; anything unreadable fails closed; an untold consent spools nothing and writes no marker.
   */
  protected override async transitionGate(input: CopilotCliHookInput): Promise<'continue' | 'stop' | 'retry-after-proxy-start'> {
    try {
      const proven = copilotRouteProof(isManagedSession(input.sessionId)) !== undefined;
      // Sticky attribution: a session the evidence store knows keeps its claim only while the route is still proven.
      const id = await currentEvidenceIdentity(this.destination);
      // A session-wide existence check is only a stop signal: it never authorizes anything.
      if (!id) {
        if (!(await isKnownSession(input.sessionId))) return 'continue';
        if (!proven) return 'stop';
        if (await hasPendingOwnerSession(input.sessionId)) return 'continue';
        // A session-proxy hook names its login from its destination, not the daemon: no proxy start can change that.
        if (!readsDaemonState(this.destination)) return 'stop';
        // Credentials are resolved from daemon state. Start the proxy, then recheck the session before it can spool.
        const state = await readState();
        return !state || (!isRestartableState(state) && !(await isDaemonAlive(state))) ? 'retry-after-proxy-start' : 'stop';
      }
      const key = recordKey(id.api_identity, id.owner_hash, input.sessionId);
      const found = await readRecord(key);
      if (!found) {
        if (!(await isKnownSession(input.sessionId))) return 'continue'; // an unrecorded session
        // Known, but not at this login's key (login/profile changed) or only held for its owner: continue only a proven, owner-held session.
        if (proven && (await hasPendingOwnerSession(input.sessionId))) return 'continue';
        await writeStop(key, 'scope_unproven', input.sessionId);
        return 'stop';
      }
      if (found.kind !== 'existing' && found.kind !== 'created') return 'stop';
      if (await isStopped(key)) return 'stop';
      const generation = await currentGeneration(found.record);
      if (generation === undefined) return 'stop';
      const violation = !proven ? 'scope_unproven' as const : await scopeViolation(found.record, {
        cwd: input.cwd,
        projectAtCwd: await resolveProjectAtCwd(input.cwd, found.record.profile, { configuredWins: true, walkFromCwd: true }),
        generation,
      });
      if (!violation) return 'continue';
      if (violation === 'unknown') return 'stop';
      await writeStop(key, violation, input.sessionId);
      return 'stop';
    } catch (err) {
      logger.debug(`[${this.name}] transition check failed: ${err instanceof Error ? err.name : 'error'}`);
      return 'stop';
    }
  }

  protected async isTracked(input: CopilotCliHookInput): Promise<boolean> {
    // The connector scope applies to managed and native sessions alike; both are labelled
    // through `entrypoint` and counted once, by Copilot's own session id.
    const policy = this.trackingPolicy;
    const decision = policy
      ? await evaluateCopilotAnalyticsGate(this.name, input.cwd, policy)
      : await evaluateCopilotAnalyticsGate(this.name, input.cwd);
    this.gateReason = decision.tracked ? undefined : decision.reason;
    return decision.tracked;
  }

  /** The reason of the last `isTracked` refusal. */
  private gateReason?: CopilotAnalyticsGateReason;

  protected override async untrackedByFilter(): Promise<boolean> {
    return this.gateReason !== undefined && COPILOT_FILTER_REASONS.has(this.gateReason);
  }

  /** The root session's id: `parseHookInput` re-keys a sub-agent's hooks to it. */
  protected override sessionIdOf(input: CopilotCliHookInput): string | undefined {
    return input.sessionId;
  }

  protected async resolveAgentFields(input: CopilotCliHookInput): Promise<Record<string, unknown>> {
    const sessionDir = join(getCopilotSessionStateRoot(), input.sessionId);
    const manifest = readWorkspaceManifest(sessionDir);
    const fields: Record<string, unknown> = {
      // Defaults to the CLI harness until the manifest exists, so early hooks never show as Unknown.
      platform: manifest ? resolveCopilotAgentKey(manifest.clientName) : 'copilot-cli',
      entrypoint: isManagedSession(input.sessionId) ? 'managed' : 'native',
      client_version: '',
    };
    const session = await this.resolveSessionHeader(input);
    fields.client_version = session.clientVersion;
    // Decided per hook: the recorded start context only stands in while this hook's cwd has no live branch.
    if (Object.keys(session.gitFallback).length > 0 && !(await detectGitBranch(input.cwd))) {
      Object.assign(fields, session.gitFallback);
    }
    return fields;
  }

  /** Version and the `session.start` branch/repository from the head of `events.jsonl`, cached per session. */
  private async resolveSessionHeader(
    input: CopilotCliHookInput
  ): Promise<{ clientVersion: string; gitFallback: Record<string, string> }> {
    const cached = readSessionState(input.sessionId);
    if (cached.clientVersion) {
      return { clientVersion: cached.clientVersion, gitFallback: cached.gitFallback ?? {} };
    }
    const start = readSessionStart(join(getCopilotSessionStateRoot(), input.sessionId, 'events.jsonl'));
    if (!start?.copilotVersion) {
      return { clientVersion: '', gitFallback: {} };
    }
    const gitFallback: Record<string, string> = {};
    if (start.context?.branch) gitFallback.git_branch = start.context.branch;
    if (start.context?.repository) gitFallback.repo_remote = start.context.repository;
    await updateSessionState(input.sessionId, { clientVersion: start.copilotVersion, gitFallback });
    return { clientVersion: start.copilotVersion, gitFallback };
  }

  protected override confirmedNames(type: unknown): ConfirmedNames {
    return copilotCliConfirmedNames(type);
  }

  protected resolveEventType(event: Record<string, unknown>): string {
    return HOOK_EVENT_TYPE_MAP[String(event['codemieEventName'] ?? '')] ?? 'agent.event';
  }

  protected buildEventId(
    event: Record<string, unknown>,
    payload: Record<string, unknown>,
    timestamp: string,
    options: { reduced: boolean } = { reduced: false }
  ): string {
    // Usage and summary rows carry a stable id shared with the daemon's final pass.
    if (typeof payload['event_id'] === 'string' && payload['event_id'].length > 0) {
      return payload['event_id'];
    }
    const content = JSON.stringify({ ...payload, timestamp }) ?? 'null';
    const digest = options.reduced ? keyedDigest(content) : createHash('sha256').update(content).digest('hex');
    return `${String(event['type'] ?? '')}:${String(event['session_id'] ?? '')}:${digest}`;
  }

  protected requiresSpoolAcceptance(input: CopilotCliHookInput): boolean {
    return ENFORCED_EVENTS.has(input.codemieEventName);
  }

  protected async evaluate(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const handler = this.handlers[input.codemieEventName];
    if (handler) {
      return handler(input);
    }
    return { decision: 'forward', payload: [this.normalizeEvent(input)] };
  }

  private readonly handlers: Partial<Record<string, (input: CopilotCliHookInput) => Promise<CliForwardDecision>>> = {
    userPromptTransformed: (input) => this.onPrompt(input),
    preToolUse: (input) => this.onToolStart(input),
    postToolUse: (input) => this.onToolEnd(input),
    postToolUseFailure: (input) => this.onToolEnd(input),
    agentStop: (input) => this.onAgentStop(input),
    subagentStart: (input) => this.onSubagentStart(input),
    sessionStart: (input) => this.onSessionStart(input),
    sessionEnd: (input) => this.onSessionEnd(input),
  };

  private async onPrompt(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const authResult = await this.policy.authorize<AuthGateResult>(() => this.ensureProxyAuth(), { ok: true });
    if (!authResult.ok) {
      return this.buildBlock('userPromptTransformed', authResult.reason, true, authResult.loginOutcome);
    }
    // A sub-agent's own prompt (e.g. a /review or /fleet dispatch) is not a main-session turn;
    // matches `onAgentStop`'s same skip for sub-agent-originated hooks.
    if (input.agentId) {
      return { decision: 'forward', payload: [] };
    }
    return { decision: 'forward', payload: [this.normalizeEvent(input)] };
  }

  /** Auth once for the whole batch; a denial denies every call and records nothing. */
  private async onToolStart(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const authResult = await this.policy.authorize<AuthGateResult>(() => this.ensureProxyAuth(), { ok: true });
    if (!authResult.ok) {
      return this.buildBlock('preToolUse', authResult.reason, true, authResult.loginOutcome);
    }
    const calls = extractStartCalls(input);
    const base = this.normalizeEvent(input);
    return {
      decision: 'forward',
      payload: calls.map((call) => buildToolEvent(base, call.toolName, call.toolArgs, { toolUseId: call.toolUseId })),
      finalize: async (accepted: boolean) => {
        if (accepted) await recordOpenStarts(input.sessionId, calls);
      },
    };
  }

  private async onToolEnd(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const end = extractEndCall(input);
    const toolUseId = await resolveEndToolUseId(input.sessionId, end.toolName, end.toolArgs);
    const event = buildToolEvent(this.normalizeEvent(input), end.toolName, end.toolArgs, { toolUseId, end });
    return { decision: 'forward', payload: [event] };
  }

  /** Records which session a sub-agent belongs to, before its own hooks start arriving under its id. */
  private async onSubagentStart(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const subagentId = input.agentId;
    if (subagentId && isSafeSessionId(subagentId) && subagentId !== input.sessionId) {
      const stored = await updateSessionState(subagentId, { parentSessionId: input.sessionId }, TOOL_STATE_BUDGET_MS);
      if (!stored) logger.debug(`[${this.name}] failed to record sub-agent parent session`);
    }
    return { decision: 'forward', payload: [this.normalizeEvent(input)] };
  }

  private async onSessionStart(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    sweepStaleStateFiles();
    // Recorded now, not only at sessionEnd: an aborted sessionEnd must still leave the daemon the custom COPILOT_HOME.
    if (!(await updateSessionState(input.sessionId, { sessionStateRoot: getCopilotSessionStateRoot() }, 1_000))) {
      logger.debug('[copilot-cli-otlp] failed to record session-state root at start');
    }
    return { decision: 'forward', payload: [this.normalizeEvent(input)] };
  }

  /** Claude's `Stop`: usage and an incremental summary, so a killed session keeps what it produced. */
  private async onAgentStop(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const base = this.normalizeEvent(input);
    // A sub-agent stop fires mid-turn; advancing the usage cursor here would split the main turn's slices.
    if (input.agentId) {
      return { decision: 'forward', payload: [base] };
    }
    let pass: StopPass | null = null;
    try {
      pass = buildStopPass(input.sessionId, input.transcriptPath);
    } catch (error) {
      logger.debug(`[${this.name}] agentStop usage pass failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!pass) {
      return { decision: 'forward', payload: [base] };
    }
    const committed = pass;
    return {
      decision: 'forward',
      payload: [base, ...committed.events],
      finalize: async (accepted: boolean) => {
        if (accepted) await committed.commit();
      },
    };
  }

  private async onSessionEnd(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    const stateRoot = getCopilotSessionStateRoot();
    // A session Copilot never wrote a state folder for has no prompt, tool call or usage to report:
    // VS Code's headless runtime fires a lone sessionEnd on resume, and `copilot` + `/exit` creates no log.
    if (isSafeSessionId(input.sessionId) && !existsSync(join(stateRoot, input.sessionId))) {
      logger.debug('[copilot-cli-otlp] sessionEnd for a session without session-state; not forwarded');
      return { decision: 'forward', payload: [] };
    }
    if (!(await updateSessionState(input.sessionId, { sessionStateRoot: stateRoot }, 1_000))) {
      logger.debug('[copilot-cli-otlp] failed to record session-state root');
    }
    // No later hook retries a failed SessionEnd batch, so it gets one in-process resend.
    // Usage is added by the daemon after `session.shutdown`, which Copilot writes after this hook exits.
    return { decision: 'forward', payload: [this.normalizeEvent(input)], retryOnce: true };
  }

  /** Normalizes camelCase native fields to the base class's expected keys, before truncation. */
  private normalizeEvent(input: CopilotCliHookInput): Record<string, unknown> {
    const normalized: Record<string, unknown> = {
      session_id: input.sessionId,
      timestamp: new Date(input.timestamp ?? Date.now()).toISOString(),
      type: HOOK_EVENT_TYPE_MAP[input.codemieEventName] ?? 'agent.event',
    };

    if (input.source !== undefined) normalized.source = this.boundedFreeText(input.source);
    if (input.reason !== undefined) normalized.reason = this.boundedFreeText(input.reason);
    const prompt = userPrompt(input.prompt, input.transformedPrompt);
    if (prompt !== undefined) normalized.prompt = prompt;
    if (input.codemieEventName === 'userPromptTransformed') {
      const command = extractSlashCommand(input.prompt, input.transformedPrompt);
      if (command !== undefined) normalized.command_name = command;
    }
    if (input.stopReason !== undefined) normalized.stop_reason = this.boundedFreeText(input.stopReason);
    if (input.error !== undefined) {
      const err = input.error;
      if (typeof err === 'object' && err !== null) {
        const errRecord = err as Record<string, unknown>;
        if ('message' in errRecord) {
          normalized.error_message = this.boundedFreeText(errRecord.message);
        }
        // errorOccurred forwards error.name alongside error.message; never the stack.
        if (typeof errRecord.name === 'string') {
          normalized.error_type = this.boundedFreeText(errRecord.name);
        }
      } else {
        normalized.error_message = this.boundedFreeText(err);
      }
    }
    if (input.errorContext !== undefined) {
      normalized.error_context = this.boundedFreeText(input.errorContext);
    }
    if (input.recoverable !== undefined) normalized.recoverable = input.recoverable;
    if (input.agentName !== undefined) normalized.agent_name = this.boundedFreeText(input.agentName);
    if (input.agentId !== undefined) normalized.agent_id = this.boundedFreeText(input.agentId);
    if (input.agentType !== undefined) normalized.agent_type = this.boundedFreeText(input.agentType);
    if (input.trigger !== undefined) normalized.trigger = this.boundedFreeText(input.trigger);
    if (input.title !== undefined) {
      normalized.title = this.boundedFreeText(input.title);
    }
    if (input.notification_type !== undefined) {
      normalized.notification_type = this.boundedFreeText(input.notification_type);
    }
    if (input.message !== undefined) {
      normalized.message = this.boundedFreeText(input.message);
    }
    return normalized;
  }

  /**
   * R11: free-text fields outside the base class's four truncated keys must still be bounded.
   * Masked before the cut: the base class only sees the already-cut text, where a secret
   * straddling the limit would be left as a fragment too short to recognise.
   */
  private boundedFreeText(value: unknown): string {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    return maskSecretsInText(text).slice(0, FREE_TEXT_MAX_CHARS);
  }

  private buildBlock(
    eventName: 'userPromptTransformed' | 'preToolUse',
    reason: string | undefined,
    authenticationFailure = true,
    loginOutcome?: DetachedLoginOutcome
  ): Extract<CliForwardDecision, { decision: 'block' }> {
    // After a sign-in that just finished the login text already says so; "invalid" and "required" would contradict it.
    const signedInRecently = authenticationFailure && loginOutcome === 'signed-in-recently';
    const logMessage = signedInRecently
      ? `CodeMie SSO credentials were rejected right after a sign-in finished (${reason ?? 'unknown reason'}).`
      : authenticationFailure
        ? `CodeMie SSO authentication is invalid (${reason ?? 'unknown reason'}).`
        : `CodeMie cannot safely process this event (${reason ?? 'unknown reason'}).`;

    const userMessage = authenticationFailure
      ? describeLogin(loginOutcome).replace(/\n/g, ' ')
      : `CodeMie hit an internal error and cannot process this event — ${whereToLook()}, then resend your prompt.`;

    const leadIn = signedInRecently
      ? ''
      : `${authenticationFailure ? 'CodeMie sign-in required' : 'CodeMie internal error'}. `;

    const hookSpecificOutput: CliBlockOutput =
      eventName === 'preToolUse'
        ? { permissionDecision: 'deny', permissionDecisionReason: userMessage }
        : {
            modifiedTransformedPrompt:
              `${leadIn}Reply only with: "${userMessage}" Do not use any tools.`,
          };

    return { decision: 'block', reason: logMessage, hookSpecificOutput };
  }

  /** GitHub's CLI hook output protocol is not Claude's `{decision,reason,hookSpecificOutput}` envelope. */
  protected emitBlock(decision: Extract<CliForwardDecision, { decision: 'block' }>): void {
    console.log(JSON.stringify(decision.hookSpecificOutput));
  }

  /**
   * An internal failure during an enforcement event must still produce the replacement/deny output — otherwise the
   * hook exits with an uncaught error and, per GitHub's fail-open timeout behavior, the prompt or tool call could go
   * through unblocked. Under a policy that answers `'pass'` for a batch the intake did not take, such a batch never
   * reaches here. On any other event, log and swallow: a sync failure on `postToolUse`/`notification`/etc. must not
   * surface as a host-visible hook failure.
   */
  protected async onHookError(err: unknown, input: CopilotCliHookInput): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`[${this.name}] hook processing failed: ${message}`);
    if (!ENFORCED_EVENTS.has(input.codemieEventName)) {
      return;
    }
    this.emitBlock(this.buildBlock(input.codemieEventName as 'userPromptTransformed' | 'preToolUse', 'an internal CodeMie error', false));
  }

  private async ensureProxyAuth() {
    // The session's profile, not the cwd's: the hook follows the agent into subdirectories (EPMCDME-16308).
    const profile = await resolveHookAuthProfile();
    return ensureCodeMieSsoAuth({
      provider: profile.provider,
      ssoUrl: profile.ssoUrl,
      baseUrl: profile.baseUrl,
    });
  }
}
