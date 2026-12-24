import { createHash } from 'node:crypto';
import { keyedDigest } from '@/agents/core/analytics-event-key.js';
import { OtlpAgentAdapter, type OtlpHookContext } from '@/agents/core/OtlpAgentAdapter.js';
import type { ConfirmedNames } from '@/agents/core/confirmed-names.js';
import { reducePrompt } from '@/agents/core/analytics-reduction.js';
import { ensureCodeMieSsoAuth, type AuthGateResult } from '@/providers/plugins/sso/sso.auth-gate.js';
import { describeLogin, type DetachedLoginOutcome } from '@/providers/plugins/sso/sso.detached-login.js';
import { resolveHookAuthProfile } from '@/agents/core/hook-auth-profile.js';
import { logger } from '@/utils/logger.js';
import {
  COPILOT_FILTER_REASONS,
  evaluateCopilotAnalyticsGate,
  type CopilotAnalyticsGateReason,
} from '@/agents/core/copilot-analytics-gate.js';
import { readCopilotConnectorScope } from '@/agents/core/copilot-connector-scope.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { whereToLook } from '@/agents/core/copilot-where-to-look.js';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from './copilot-chat-otlp.constants.js';
import { type ChatBlockOutput, type ChatForwardDecision, type CopilotChatHookInput, isCopilotChatHookInput } from './copilot-chat-otlp.types.js';

const HOOK_EVENT_TYPE_MAP: Record<string, string> = {
  SessionStart: 'agent.session.start',
  UserPromptSubmit: 'agent.prompt.submit',
  PreToolUse: 'agent.tool.start',
  PostToolUse: 'agent.tool.end',
  Stop: 'agent.session.stop',
  SubagentStart: 'agent.subagent.start',
  SubagentStop: 'agent.subagent.stop',
  PreCompact: 'agent.session.compact',
};

/** Enforcement points: block the session/prompt, deny tools as defense in depth. */
const ENFORCED_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse']);

/** The block reason of a hook that failed inside CodeMie. */
const INTERNAL_ERROR = 'an internal CodeMie error';

/** `text` with its first letter upper-cased, for the start of a sentence. */
function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The user turned analytics off (or excluded this project, or the opt-out file is unreadable).
 * Nothing is collected, but a block here would stop their Copilot Chat session/prompts/tools — so
 * these stay silent; `codemie proxy analytics status` explains why nothing is collected.
 */
const ANALYTICS_OPT_OUT_REASONS: ReadonlySet<CopilotAnalyticsGateReason> = new Set<CopilotAnalyticsGateReason>([
  'preferences-corrupt',
  'analytics-disabled',
  'project-excluded',
]);

export class CopilotChatOtlpPlugin extends OtlpAgentAdapter<CopilotChatHookInput, ChatBlockOutput> {
  public readonly name = COPILOT_CHAT_OTLP_AGENT_NAME;

  protected parseHookInput(raw: string): CopilotChatHookInput | null {
    const parsed: unknown = JSON.parse(raw);
    return isCopilotChatHookInput(parsed) ? parsed : null;
  }

  protected extractHookContext(hookInput: CopilotChatHookInput): OtlpHookContext {
    // The session id pins the session's analytics project (no evidence inputs: nothing is stamped).
    const sessionId = this.sessionIdOf(hookInput);
    return {
      cwd: typeof hookInput.cwd === 'string' ? hookInput.cwd : '',
      prompt: hookInput.hook_event_name === 'UserPromptSubmit' ? hookInput.prompt : undefined,
      ...(sessionId ? { sessionId } : {}),
    };
  }

  protected async isTracked(hookInput: CopilotChatHookInput): Promise<boolean> {
    const decision = await evaluateCopilotAnalyticsGate(this.name, this.cwdOrUndefined(hookInput));
    this.gateReason = decision.tracked ? undefined : decision.reason;
    return decision.tracked && this.hasRequiredIdentity(hookInput);
  }

  /** The reason of the last `isTracked` gate refusal; none when the gate passed and the hook lacked its identity. */
  private gateReason?: CopilotAnalyticsGateReason;

  /** A hook with no folder or no session id is never the developer's filter, whatever the gate answered without a folder. */
  protected override async untrackedByFilter(hookInput: CopilotChatHookInput): Promise<boolean> {
    if (!this.hasRequiredIdentity(hookInput)) return false;
    return this.gateReason !== undefined && COPILOT_FILTER_REASONS.has(this.gateReason);
  }

  protected override sessionIdOf(hookInput: CopilotChatHookInput): string | undefined {
    return typeof hookInput.session_id === 'string' ? hookInput.session_id : undefined;
  }

  protected async onUntrackedHook(hookInput: CopilotChatHookInput): Promise<void> {
    if (!ENFORCED_EVENTS.has(hookInput.hook_event_name)) {
      return;
    }

    const decision = await evaluateCopilotAnalyticsGate(this.name, this.cwdOrUndefined(hookInput));
    if (!decision.tracked && ANALYTICS_OPT_OUT_REASONS.has(decision.reason)) {
      return;
    }

    const scope = await readCopilotConnectorScope(this.name);
    if (scope.kind === 'corrupt') {
      this.emitBlock(
        this.buildBlock(hookInput.hook_event_name, this.policy.scopeCorruptReason(), false)
      );
      return;
    }
    if (!scope.value.enabled) {
      return;
    }
    if (!this.hasRequiredIdentity(hookInput)) {
      this.emitBlock(
        this.buildBlock(
          hookInput.hook_event_name,
          'required session identity or working directory is missing',
          false
        )
      );
    }
  }

  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return {
      platform: 'copilot-chat',
      // The host version is not detected: left empty rather than guessed.
      client_version: '',
    };
  }

  /** Copilot Chat has no slash command: only auto markers and ticket and MR refs are kept. */
  protected override reducePromptBody(hookEvent: Record<string, unknown>): string {
    const prompt = hookEvent['prompt'];
    // No prompt is no prompt body, as in the base class: never the fixed phrase, which the backend would take as one.
    return typeof prompt === 'string' && prompt !== '' ? reducePrompt(prompt, { commandName: '' }) : '';
  }

  /** `agent_type` is written by VS Code itself, the type of an agent that runs or ran; no event carries a skill name. */
  protected override confirmedNames(): ConfirmedNames {
    return { fields: new Set(['agent_type']) };
  }

  protected resolveEventType(event: Record<string, unknown>): string {
    return HOOK_EVENT_TYPE_MAP[String(event['hook_event_name'] ?? '')] ?? 'agent.event';
  }

  protected buildEventId(
    event: Record<string, unknown>,
    payload: Record<string, unknown>,
    timestamp: string,
    options: { reduced: boolean } = { reduced: false }
  ): string {
    const content = JSON.stringify({ ...payload, timestamp }) ?? 'null';
    const digest = options.reduced ? keyedDigest(content) : createHash('sha256').update(content).digest('hex');
    return `${String(event['type'] ?? '')}:${String(event['session_id'] ?? '')}:${digest}`;
  }

  protected requiresSpoolAcceptance(input: CopilotChatHookInput): boolean {
    return ENFORCED_EVENTS.has(input.hook_event_name);
  }

  protected async evaluate(hookInput: CopilotChatHookInput): Promise<ChatForwardDecision> {
    if (!ENFORCED_EVENTS.has(hookInput.hook_event_name)) {
      return { decision: 'forward', payload: [hookInput] };
    }

    const scope = await readCopilotConnectorScope(this.name);
    if (scope.kind === 'corrupt') {
      return this.buildBlock(hookInput.hook_event_name, this.policy.scopeCorruptReason(), false);
    }
    if (!scope.value.enabled) {
      return { decision: 'forward', payload: [] };
    }
    if (!this.hasRequiredIdentity(hookInput)) {
      return this.buildBlock(
        hookInput.hook_event_name,
        'required session identity or working directory is missing',
        false
      );
    }

    const authResult = await this.policy.authorize<AuthGateResult>(() => this.ensureProxyAuth(), { ok: true });
    if (authResult.ok) {
      return { decision: 'forward', payload: [hookInput] };
    }

    return this.buildBlock(hookInput.hook_event_name, authResult.reason, true, authResult.loginOutcome);
  }

  private cwdOrUndefined(input: CopilotChatHookInput): string | undefined {
    return typeof input.cwd === 'string' ? input.cwd : undefined;
  }

  private hasRequiredIdentity(input: CopilotChatHookInput): input is CopilotChatHookInput & {
    cwd: string;
    session_id: string;
  } {
    return (
      typeof input.cwd === 'string' &&
      input.cwd.length > 0 &&
      typeof input.session_id === 'string' &&
      isSafeSessionId(input.session_id)
    );
  }

  private buildBlock(
    eventName: CopilotChatHookInput['hook_event_name'],
    reason: string | undefined,
    authenticationFailure = true,
    loginOutcome?: DetachedLoginOutcome
  ): Extract<ChatForwardDecision, { decision: 'block' }> {
    // After a sign-in that just finished the login text already says so; "invalid" would contradict it.
    const message = authenticationFailure
      ? loginOutcome === 'signed-in-recently'
        ? describeLogin(loginOutcome)
        : `CodeMie SSO authentication is invalid (${reason ?? 'unknown reason'}).\n${describeLogin(loginOutcome)}`
      : `CodeMie cannot safely process this event (${reason ?? 'unknown reason'}). ${reason === INTERNAL_ERROR ? `${capitalised(whereToLook())}, fix` : 'Fix'} the issue, then re-send your prompt.`;

    const hookSpecificOutput: ChatBlockOutput =
      eventName === 'PreToolUse'
        ? { permissionDecision: 'deny', permissionDecisionReason: message }
        : { continue: false, stopReason: message };

    return { decision: 'block', reason: message, hookSpecificOutput };
  }

  /** VS Code's hook output protocol is not Claude's `{decision,reason,hookSpecificOutput}` envelope. */
  protected emitBlock(decision: Extract<ChatForwardDecision, { decision: 'block' }>): void {
    console.log(JSON.stringify(decision.hookSpecificOutput));
  }

  /**
   * An internal failure (daemon start, forward) during an enforcement event must still produce
   * VS Code's block output — otherwise the hook exits with an uncaught error and the prompt
   * goes through unblocked. Under a policy that answers `'pass'` for a batch the intake did not
   * take, such a batch never reaches here. On any other event, log and swallow: a sync failure on
   * `Stop`/`PostToolUse`/etc. must not surface as a host-visible hook failure.
   */
  protected async onHookError(err: unknown, input: CopilotChatHookInput): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`[${this.name}] hook processing failed: ${message}`);
    if (!ENFORCED_EVENTS.has(input.hook_event_name)) {
      return;
    }
    this.emitBlock(this.buildBlock(input.hook_event_name, INTERNAL_ERROR, false));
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
