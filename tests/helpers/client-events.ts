/**
 * One session of each client of the local folder, played through this build's `codemie hook` as the client's own
 * hook entry runs it: Claude Code and Copilot Chat give the event as `hook_event_name` in the JSON on stdin, Copilot CLI
 * as `--event <name>` with a camelCase body. A Claude Code session's own telemetry is posted to the daemon as OTLP.
 * A Copilot CLI session also gets the transcript Copilot itself writes under `session-state/<id>/`: its start, and the
 * shutdown with the token rollup written after the sessionEnd hook, so its end is forwarded as a real run's is.
 */
import { appendFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { runHook, type HookRun } from './local-daemon.js';
import type { LocalClientName } from './local-folder-home.js';

/** The hook agent of each client, as its hook entries name it. */
export const HOOK_AGENT: Record<LocalClientName, string> = {
  'claude-code': 'claude-code-otlp',
  'copilot-cli': 'copilot-cli-otlp',
  'copilot-chat': 'copilot-chat-otlp',
};

export interface ClientEvent {
  /** The `--event` of a Copilot CLI hook; none for the others. */
  event?: string;
  input: Record<string, unknown>;
}

export type Step = 'start' | 'prompt' | 'tool' | 'end';

/** The hook event of `step` for `client`, in a session `sessionId` working in `cwd`. */
export function clientEvent(client: LocalClientName, step: Step, sessionId: string, cwd: string): ClientEvent {
  switch (client) {
    case 'claude-code': {
      const base = { session_id: sessionId, cwd, transcript_path: join(cwd, '.claude-transcript', `${sessionId}.jsonl`) };
      const events: Record<Step, Record<string, unknown>> = {
        start: { hook_event_name: 'SessionStart', source: 'startup' },
        prompt: { hook_event_name: 'UserPromptSubmit', prompt: 'list the files' },
        tool: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
        end: { hook_event_name: 'SessionEnd', reason: 'exit' },
      };
      return { input: { ...base, ...events[step] } };
    }
    case 'copilot-cli': {
      const base = { sessionId, cwd, timestamp: Date.now() };
      const events: Record<Step, ClientEvent> = {
        start: { event: 'sessionStart', input: { ...base, source: 'new', initialPrompt: 'hello' } },
        prompt: { event: 'userPromptTransformed', input: { ...base, prompt: 'list the files', transformedPrompt: 'list the files' } },
        tool: { event: 'preToolUse', input: { ...base, toolCalls: [{ id: 'call_1', name: 'bash', args: { command: 'ls' } }] } },
        end: { event: 'sessionEnd', input: { ...base, reason: 'complete' } },
      };
      return events[step];
    }
    case 'copilot-chat': {
      const base = { session_id: sessionId, sessionId, cwd, timestamp: new Date().toISOString() };
      const events: Record<Step, Record<string, unknown>> = {
        start: { hook_event_name: 'SessionStart', source: 'new' },
        prompt: { hook_event_name: 'UserPromptSubmit', prompt: 'list the files' },
        tool: { hook_event_name: 'PreToolUse', tool_name: 'run_in_terminal', tool_input: { command: 'ls' } },
        end: { hook_event_name: 'Stop' },
      };
      return { input: { ...base, ...events[step] } };
    }
  }
}

/** Runs the hook of one step of a client's session; resolves with its exit and output. */
export async function playStep(
  homes: { codemieHome: string; userHome: string },
  client: LocalClientName,
  step: Step,
  sessionId: string,
  cwd: string,
  env: Record<string, string> = {}
): Promise<HookRun> {
  const { event, input } = clientEvent(client, step, sessionId, cwd);
  const transcript = client === 'copilot-cli'
    ? join(env.COPILOT_HOME ?? join(homes.userHome, '.copilot'), 'session-state', sessionId, 'events.jsonl')
    : undefined;
  if (transcript && step === 'start') {
    mkdirSync(dirname(transcript), { recursive: true });
    appendFileSync(transcript, transcriptLine('session.start', { startTime: new Date().toISOString(), copilotVersion: '1.0.92' }));
  }
  const run = await runHook(homes, HOOK_AGENT[client], input, env, event ? ['--event', event] : []);
  // Copilot writes its token rollup after the sessionEnd hook exits; the daemon reads it from there.
  if (transcript && step === 'end' && existsSync(transcript)) {
    appendFileSync(transcript, transcriptLine('session.shutdown', {
      modelMetrics: { 'gpt-test': { requests: { count: 1 }, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    }));
  }
  return run;
}

/** One line of Copilot CLI's own transcript (`session-state/<id>/events.jsonl`), stamped now. */
function transcriptLine(type: string, data: Record<string, unknown>): string {
  return `${JSON.stringify({ type, timestamp: new Date().toISOString(), data })}\n`;
}

/** Plays `steps` of one session in order; resolves with every hook's run. */
export async function playSession(
  homes: { codemieHome: string; userHome: string },
  client: LocalClientName,
  sessionId: string,
  cwd: string,
  env: Record<string, string> = {},
  steps: Step[] = ['start', 'prompt']
): Promise<HookRun[]> {
  const runs: HookRun[] = [];
  for (const step of steps) runs.push(await playStep(homes, client, step, sessionId, cwd, env));
  return runs;
}

export type Signal = 'logs' | 'metrics' | 'traces';

/** A Claude Code OTLP export of `signal` naming `sessionId` where the daemon reads it: a log record, a data point, a span. */
export function claudeExport(signal: Signal, sessionId: string): Record<string, unknown> {
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const resource = { attributes: [attribute('service.name', 'claude-code')] };
  const now = `${BigInt(Date.now()) * 1_000_000n}`;
  const session = [attribute('session.id', sessionId)];
  switch (signal) {
    case 'logs':
      return {
        resourceLogs: [{
          resource,
          scopeLogs: [{
            scope: { name: 'com.anthropic.claude_code.events' },
            logRecords: [{ timeUnixNano: now, body: { stringValue: 'claude_code.user_prompt' }, attributes: [...session, attribute('event.name', 'user_prompt')] }],
          }],
        }],
      };
    case 'metrics':
      return {
        resourceMetrics: [{
          resource,
          scopeMetrics: [{
            scope: { name: 'com.anthropic.claude_code' },
            metrics: [{
              name: 'claude_code.token.usage',
              unit: 'tokens',
              sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ timeUnixNano: now, asInt: '42', attributes: [...session, attribute('type', 'input')] }] },
            }],
          }],
        }],
      };
    case 'traces':
      return {
        resourceSpans: [{
          resource,
          scopeSpans: [{
            scope: { name: 'com.anthropic.claude_code' },
            spans: [{
              traceId: '0123456789abcdef0123456789abcdef',
              spanId: '0123456789abcdef',
              name: 'claude_code.interaction',
              kind: 1,
              startTimeUnixNano: now,
              endTimeUnixNano: now,
              attributes: session,
            }],
          }],
        }],
      };
  }
}

/** Posts an OTLP export of `signal` to the daemon at `url` with the gateway key; resolves with the HTTP status. */
export async function postOtlp(url: string, signal: Signal, body: unknown): Promise<number> {
  const response = await fetch(`${url}/v1/analytics/otlp/v1/${signal}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer codemie-proxy' },
    body: JSON.stringify(body),
  });
  return response.status;
}
