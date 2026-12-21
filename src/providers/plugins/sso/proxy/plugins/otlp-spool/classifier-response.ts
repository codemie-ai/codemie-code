/**
 * Recognition of Claude Code's auto-mode safety check (the "security monitor" classifier call) and reading of
 * its usage from the response, JSON or SSE. Pure functions: nothing here touches the spool or the network.
 */

/** Every safety-check system prompt starts with this sentence. */
export const SAFETY_CHECK_SENTENCE = 'You are a security monitor for autonomous AI coding agents.';

export interface SafetyCheckUsage {
  messageId: string;
  /** The body's model. */
  model: string;
  stopReason: string;
  usage: Record<string, unknown>;
  /** Filled by the caller from the response header: streamed bodies never carry it. */
  backendModel?: string;
}

export type SafetyCheckParse = SafetyCheckUsage | { rejected: 'failed' | 'no_message_id' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text of each `system` block (or of the string `system`). */
function systemTexts(system: unknown): string[] {
  if (typeof system === 'string') return [system];
  if (!Array.isArray(system)) return [];
  return system.map((block) => (isRecord(block) && typeof block['text'] === 'string' ? block['text'] : ''));
}

/** A request with a system block starting with the safety-check sentence and no tools. */
export function isSafetyCheckBody(body: Record<string, unknown>): boolean {
  const tools = body['tools'];
  if (Array.isArray(tools) && tools.length > 0) return false;
  if (tools !== undefined && !Array.isArray(tools)) return false;
  return systemTexts(body['system']).some((text) => text.startsWith(SAFETY_CHECK_SENTENCE));
}

function fromMessage(message: Record<string, unknown>, stopReason: string, usage: Record<string, unknown>): SafetyCheckParse {
  const id = typeof message['id'] === 'string' ? message['id'] : '';
  if (!id) return { rejected: 'no_message_id' };
  return {
    messageId: id,
    model: typeof message['model'] === 'string' ? message['model'] : 'unknown',
    stopReason,
    usage,
  };
}

function parseJsonMessage(text: string): SafetyCheckParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rejected: 'failed' };
  }
  if (!isRecord(parsed) || parsed['type'] !== 'message' || !isRecord(parsed['usage'])) return { rejected: 'failed' };
  return fromMessage(parsed, typeof parsed['stop_reason'] === 'string' ? parsed['stop_reason'] : '', parsed['usage']);
}

/**
 * `message_delta` usage over the `message_start` one. A translating gateway may send null or 0 for counts it does not
 * repeat, also inside a nested object such as `cache_creation`: the earlier value is kept then.
 */
function mergeUsage(start: Record<string, unknown>, delta: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...start };
  for (const [key, value] of Object.entries(delta)) {
    const earlier = merged[key];
    if (value === null || value === undefined) continue;
    if (value === 0 && typeof earlier === 'number' && earlier !== 0) continue;
    merged[key] = isRecord(value) && isRecord(earlier) ? mergeUsage(earlier, value) : value;
  }
  return merged;
}

function parseSse(text: string): SafetyCheckParse {
  let message: Record<string, unknown> | undefined;
  let usage: Record<string, unknown> = {};
  let stopReason = '';
  let stopped = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue; // a closing sentinel some gateways add; it carries no usage
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return { rejected: 'failed' };
    }
    if (!isRecord(event)) continue;
    if (event['type'] === 'error') return { rejected: 'failed' };
    if (event['type'] === 'message_start' && isRecord(event['message'])) {
      message = event['message'];
      if (isRecord(message['usage'])) usage = { ...message['usage'] };
    } else if (event['type'] === 'message_delta') {
      if (isRecord(event['delta']) && typeof event['delta']['stop_reason'] === 'string') stopReason = event['delta']['stop_reason'];
      if (isRecord(event['usage'])) usage = mergeUsage(usage, event['usage']);
    } else if (event['type'] === 'message_stop') {
      stopped = true;
    }
  }
  if (!message || !stopped) return { rejected: 'failed' };
  return fromMessage(message, stopReason, usage);
}

/** Reads the usage of a finished, decoded safety-check response; a body that is not a whole message is `failed`. */
export function parseSafetyCheckResponse(body: Buffer, contentType: string): SafetyCheckParse {
  const text = body.toString('utf-8');
  // A gateway may label a stream wrongly or not at all; a JSON message never starts like one.
  const isStream = contentType.toLowerCase().includes('text/event-stream') || /^\s*(event|data):/.test(text);
  return isStream ? parseSse(text) : parseJsonMessage(text);
}
