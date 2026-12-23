import { Command } from 'commander';
import { logger } from '@/utils/logger.js';
import type { BaseHookEvent } from '@/agents/core/types.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { resolveCollection } from '../shared/analytics-collection/resolve.js';
import { destinationFromEnv, intakeFromEnv } from '../shared/analytics-collection/destination.js';
import { localSender } from '../shared/analytics-collection/local-sender.js';
import { OtlpAgents } from './otlp-agents.js';
import type { SessionStartEvent } from '../hook.js';

/**
 * The `codemie hook` command itself: read the event from stdin, decide whether this entry sends it, and hand an OTLP
 * agent's event to its adapter. It runs on every agent tool call (twice), on a slow CPU, inside the agent's hook
 * timeout, so this module imports only what that path needs. Everything else (the legacy per-agent pipeline in
 * ../hook.ts, the agent adapters of the other agents, sign-in) is loaded by a dynamic import on the path that uses it.
 * A test (hook-fast-path.test.ts) guards the import graph of this module.
 */

/**
 * Read JSON from stdin
 */
async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

/**
 * Stamps `--event <name>` onto the parsed JSON body as `codemieEventName`, for hosts whose
 * native hook payload carries no event-name field (e.g. Copilot CLI's camelCase events). Falls
 * back to the raw, unmodified input on a parse failure, so `OtlpAgentAdapter.processOtlpEvent`'s
 * own `JSON.parse` — not this helper — is what surfaces a malformed-input error.
 */
export function injectEventName(raw: string, eventName: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return raw;
    }
    return JSON.stringify({ ...(parsed as Record<string, unknown>), codemieEventName: eventName });
  } catch {
    return raw;
  }
}

/**
 * Debug-log which CODEMIE_* variables are present when CODEMIE_AGENT is missing — NAMES ONLY.
 * Values can carry credentials (CODEMIE_API_KEY, CODEMIE_OPENAI_API_KEY, profile config)
 * and the log file is attached to bug reports and support requests.
 */
export function logMissingAgentEnv(): void {
  const codemieEnvVars = Object.keys(process.env)
    .filter(key => key.startsWith('CODEMIE_'))
    .join(', ');
  logger.debug(`[hook:debug] CODEMIE_AGENT missing. Available CODEMIE_* vars: ${codemieEnvVars || 'none'}`);
}

/**
 * Whether this hook invocation belongs to a CodeMie-managed session
 * (both CODEMIE_AGENT and CODEMIE_SESSION_ID are set). Debug-logs why not.
 */
function isCodemieManagedSession(): boolean {
  if (!process.env.CODEMIE_AGENT) {
    logMissingAgentEnv();
    return false;
  }
  if (!process.env.CODEMIE_SESSION_ID) {
    logger.debug('[hook:debug] CODEMIE_SESSION_ID missing, not a CodeMie session, skipping');
    return false;
  }
  return true;
}

/** `--source` value of the OTLP entries in the CodeMie Claude plugin's own hooks.json. */
const SHIPPED_PLUGIN_HOOK_SOURCE = 'plugin';
/** Agents whose launch also installs a marked entry, so their connector's unmarked entry yields to it. */
const SESSION_PROXY_MARKED_AGENTS: ReadonlySet<string> = new Set(['claude-code-otlp', 'copilot-cli-otlp']);

/**
 * Whether this OTLP hook invocation leaves the event to the other entry, so each event is sent once. A Claude Code
 * or Copilot CLI launch with a session proxy fires both the launch's marked entry (the shipped Claude plugin's, the
 * Copilot launcher's hook file) and, on a connected home, the connector's unmarked entry: the marked one sends only
 * with a session proxy, the connector's only without one.
 * Decided before any destination is resolved, so a stood-down hook reads no daemon state and starts no daemon.
 */
function otlpHookStandsDown(opts: { agent?: string; source?: string }, env: NodeJS.ProcessEnv): boolean {
  // The marked entry sends only when the launch confirmed it is installed for this agent (`CODEMIE_SESSION_ANALYTICS_HOOKS`,
  // set by the launcher once the Copilot hook file is written or the Claude plugin is known to load). Without that
  // confirmation the connector's entry keeps sending (to the session proxy, when the launch has one), so a failed
  // hook-file write or a plugin that is not loaded never leaves the launch with no sender. One predicate for both
  // entries: exactly one of them sends.
  const marked =
    intakeFromEnv(env) !== null &&
    opts.agent !== undefined &&
    SESSION_PROXY_MARKED_AGENTS.has(opts.agent) &&
    env.CODEMIE_SESSION_ANALYTICS_HOOKS?.trim() === opts.agent;
  return opts.source === SHIPPED_PLUGIN_HOOK_SOURCE ? !marked : marked;
}

/**
 * Create unified hook command
 * Routes to appropriate handler based on hook_event_name in JSON payload
 */
export function createHookCommand(): Command {
  return new Command('hook')
    .description('Unified hook event handler (called by agent plugins)')
    .option('--agent <name>', 'Agent name for hook attribution')
    .option('--event <name>', 'Event name for hosts whose hook payload carries none (e.g. Copilot CLI)')
    .option('--source <name>', `Which entry invoked the hook: '${SHIPPED_PLUGIN_HOOK_SOURCE}' for the CodeMie Claude plugin's own entry`)
    .action(async (opts: { agent?: string; event?: string; source?: string }) => {
      const hookStartTime = Date.now();
      let event: BaseHookEvent | null = null;

      // Graceful teardown: Claude Code may SIGTERM/SIGINT this hook while the
      // SessionEnd sync is still running. The FIRST signal only aborts the sync
      // loops — they persist progress at the next checkpoint, release the sync
      // lock, and the process exits normally. A SECOND signal forces exit
      // (defense against a hung HTTP request).
      const abortController = new AbortController();
      const forceExit = () => process.exit(1);
      const requestAbort = (signal: NodeJS.Signals) => {
        logger.debug(`[hook] Received ${signal}; aborting in-flight work gracefully (repeat signal to force exit)`);
        abortController.abort();
        process.once('SIGTERM', forceExit);
        process.once('SIGINT', forceExit);
      };
      process.once('SIGTERM', requestAbort);
      process.once('SIGINT', requestAbort);

      try {
        // Read JSON from stdin
        const input = await readStdin();

        // Log raw input at debug level (may contain sensitive data)
        logger.debug(`[hook] Received input (${input.length} bytes)`);

        // Parse JSON
        try {
          event = JSON.parse(input) as BaseHookEvent;
          // The fields are the synthesized start's and the in-process plugin's, never a client's
          delete (event as Partial<SessionStartEvent>).startTime;
          delete (event as Partial<SessionStartEvent>).agent_home;
        } catch (parseError: unknown) {
          const parseMsg = parseError instanceof Error ? parseError.message : String(parseError);
          logger.error(`[hook] Failed to parse JSON input: ${parseMsg}`);
          logger.debug(`[hook] Invalid JSON: ${input.substring(0, 200)}...`);
          console.error(`codemie hook: failed to parse hook input JSON: ${parseMsg}`);
          process.exit(2); // Blocking error
        }

        if (otlpHookStandsDown(opts, process.env)) {
          logger.debug(`[hook] ${opts.agent} entry (source: ${opts.source ?? 'connector'}) stands down for this launch`);
          await logger.close();
          process.exitCode = 0;
          return;
        }

        const analyticsAgent = await OtlpAgents.load(opts.agent!);
        if (analyticsAgent) {
          const otlpInput = opts.event ? injectEventName(input, opts.event) : input;
          const collection = await resolveCollection();
          // The launch's own destination (a session proxy's, or a JWT launch's do-not-send one) is built from the env and
          // reads nothing, so it is handed over as a value. The background one reads daemon state and stored credentials:
          // the adapter resolves it itself, once, only after its tracked gate passed.
          const launch = destinationFromEnv(process.env);
          // The session proxy's intake (address and per-launch key) is a credential: bound into the sender here, never
          // part of the destination and never handed to the adapter.
          const intake = launch?.source === 'session-proxy' ? intakeFromEnv(process.env) : null;
          const localIntake = collection.intake;
          await analyticsAgent.processOtlpEvent(otlpInput, {
            ensureOtlpProxy: collection.launcher,
            policy: collection.hookPolicy(),
            ...(launch ? { destination: launch } : { resolveDestination: () => collection.destination() }),
            forwardOtlpEventsToSpool: intake
              ? (events, agentName, forwardOpts) => forwardOtlpEventsToSpool(events, agentName, { ...forwardOpts, intake })
              : localIntake
                ? localSender(localIntake)
                : forwardOtlpEventsToSpool,
          });
          await logger.close();
          process.exitCode = 0;
          return;
        }

        // Global hooks fire for non-CodeMie `claude` runs too: nothing to track, exit 0 quietly
        if (!isCodemieManagedSession()) {
          await logger.close();
          process.exitCode = 0;
          return;
        }

        // Every other agent runs the per-agent pipeline (session records, metrics, sync): the module that holds it is
        // loaded here and only here, so an OTLP hook never loads it.
        const { runLegacyHook } = await import('../hook.js');
        if (!(await runLegacyHook(event, input, abortController.signal, hookStartTime))) {
          return; // Validation failed: it set the exit code
        }

        // Flush logger before exit to ensure write completes
        await logger.close();
        // Use process.exitCode instead of process.exit() to allow graceful shutdown
        // This prevents Windows libuv UV_HANDLE_CLOSING assertion failures
        process.exitCode = 0;

      } catch (error: unknown) {
        const totalDuration = Date.now() - hookStartTime;
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;

        // Log detailed error information
        const eventName = event?.hook_event_name || 'unknown';
        const sessionId = event?.session_id || 'unknown';

        logger.error(
          `[hook] Failed to handle ${eventName} event (${totalDuration}ms): ${message}`
        );

        if (stack) {
          logger.debug(`[hook] Error stack: ${stack}`);
        }

        logger.debug(`[hook] Event details: agent_session=${sessionId}`);

        // Flush logger before exit
        await logger.close();
        // Surface a one-line reason on stderr: agents report a bare "Failed with
        // non-blocking status code: No stderr output" when the hook exits
        // non-zero silently, leaving the real cause only in the file log.
        console.error(`codemie hook: ${eventName} failed: ${message}`);
        // Use process.exitCode instead of process.exit() to allow graceful shutdown
        // This prevents Windows libuv UV_HANDLE_CLOSING assertion failures
        process.exitCode = 1;
      } finally {
        // Remove signal handlers registered for this invocation
        process.removeListener('SIGTERM', requestAbort);
        process.removeListener('SIGINT', requestAbort);
        process.removeListener('SIGTERM', forceExit);
        process.removeListener('SIGINT', forceExit);
      }
    });
}
