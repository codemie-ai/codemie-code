/**
 * Azure OpenAI request policies selected after the upstream wire is known.
 *
 * Conversion and policy application are separate operations. Conversion maps
 * one protocol into another; these policies only preserve fields documented by
 * the selected Azure/OpenAI wire and report fields that were removed.
 *
 * The only caller is the protocol plugin (priority 12), which applies the policy
 * for the final route and again after every route/token retry.
 *
 * Overlap with the shared `request-sanitizer` plugin: it also strips `reasoning`,
 * `reasoningSummary` and `reasoning_summary`, but only for a fixed client list
 * (codemie-code, codemie-opencode*). The allow-lists here stay self-contained so
 * that every other client (codex, pi, kimi, agy, copilot, claude) is covered too.
 * The overlap is intentional and harmless: this policy runs first.
 */

export type AzureOpenAIWire = 'chat' | 'responses';
export type AzureOpenAITransport = 'classic' | 'v1';
export type AzureOpenAIWirePolicyName = 'classic-chat' | 'v1-chat' | 'v1-responses';

export interface AzureOpenAIWirePolicyContext {
  wire: AzureOpenAIWire;
  transport: AzureOpenAITransport;
}

export interface AzureOpenAIWirePolicyResult {
  value: unknown;
  modified: boolean;
  removed: string[];
  /** Same entries as `removed`; allow-listed scalar fields also show a short safe value (e.g. `reasoning_effort=high`). */
  details: string[];
  policy: AzureOpenAIWirePolicyName;
}

// Classic deployments expose a smaller, compatibility-oriented contract than
// the current v1 Chat schema. Keep this policy conservative; v1 has its own
// broader documented field set below.
const CLASSIC_CHAT_FIELDS = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'n',
  'stop',
  'max_tokens',
  'max_completion_tokens',
  'reasoning_effort',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'response_format',
  'seed',
  'user',
]);

const V1_CHAT_FIELDS = new Set([
  ...CLASSIC_CHAT_FIELDS,
  'audio',
  'function_call',
  'functions',
  'metadata',
  'reasoning_effort',
  'parallel_tool_calls',
  'service_tier',
  'modalities',
  'prediction',
  'prompt_cache_key',
  'prompt_cache_options',
  'prompt_cache_retention',
  'safety_identifier',
  'top_logprobs',
  'store',
  'verbosity',
  'web_search_options',
]);

const V1_RESPONSES_FIELDS = new Set([
  'model',
  'input',
  'instructions',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'max_output_tokens',
  'max_tool_calls',
  'reasoning',
  'text',
  'top_logprobs',
  'response_format',
  'parallel_tool_calls',
  'service_tier',
  'user',
  'store',
  'metadata',
  'previous_response_id',
  'conversation',
  'background',
  'truncation',
  'include',
  'context_management',
  'moderation',
  'prompt',
  'prompt_cache_key',
  'prompt_cache_options',
  'prompt_cache_retention',
  'client_metadata',
  'safety_identifier',
  'verbosity',
]);

const CHAT_MESSAGE_FIELDS = new Set([
  'role',
  'content',
  'name',
  'tool_call_id',
  'tool_calls',
  'function_call',
  'refusal',
  'audio',
]);

const CHAT_CONTENT_FIELDS = new Set([
  'type',
  'text',
  'image_url',
  'file',
  'input_audio',
  'prompt_cache_breakpoint',
  'refusal',
]);

const CHAT_IMAGE_FIELDS = new Set(['url', 'detail']);
const CHAT_FILE_FIELDS = new Set(['file_data', 'file_id', 'filename']);
const CHAT_AUDIO_FIELDS = new Set(['data', 'format']);
const CHAT_MESSAGE_AUDIO_FIELDS = new Set(['id', 'data', 'expires_at']);
const CHAT_TOOL_FIELDS = new Set(['type', 'function']);
const V1_CHAT_TOOL_FIELDS = new Set(['type', 'function', 'custom']);
const CHAT_FUNCTION_FIELDS = new Set(['name', 'description', 'parameters', 'strict']);
const CHAT_CUSTOM_FIELDS = new Set(['name', 'description', 'format']);
const CHAT_TOOL_CALL_FIELDS = new Set(['id', 'type', 'function']);
const CHAT_TOOL_CALL_FUNCTION_FIELDS = new Set(['name', 'arguments']);
const CHAT_TOOL_CHOICE_FIELDS = new Set(['type', 'function']);
const CHAT_TOOL_CHOICE_MODES = new Set(['none', 'auto', 'required']);
const V1_CHAT_TOOL_CHOICE_FIELDS = new Set(['type', 'function', 'custom']);
const CHAT_TOOL_CHOICE_FUNCTION_FIELDS = new Set(['name']);

export function applyAzureOpenAIWirePolicy(
  value: unknown,
  context: AzureOpenAIWirePolicyContext,
): AzureOpenAIWirePolicyResult {
  const policy = getPolicyName(context);
  if (!isPlainObject(value)) {
    return { value, modified: false, removed: [], details: [], policy };
  }

  if (context.wire === 'responses') {
    return applyResponsesPolicy(value, policy);
  }

  return applyChatPolicy(value, policy);
}

function getPolicyName(context: AzureOpenAIWirePolicyContext): AzureOpenAIWirePolicyName {
  if (context.wire === 'responses') return 'v1-responses';
  return context.transport === 'v1' ? 'v1-chat' : 'classic-chat';
}

function applyResponsesPolicy(
  value: Record<string, unknown>,
  policy: AzureOpenAIWirePolicyName,
): AzureOpenAIWirePolicyResult {
  const removed: string[] = [];
  const body = filterObject(value, V1_RESPONSES_FIELDS, '', removed);
  return { value: body, modified: removed.length > 0, removed, details: describeRemoved(value, removed), policy };
}

function applyChatPolicy(
  value: Record<string, unknown>,
  policy: AzureOpenAIWirePolicyName,
): AzureOpenAIWirePolicyResult {
  const removed: string[] = [];
  const fields = policy === 'v1-chat' ? V1_CHAT_FIELDS : CLASSIC_CHAT_FIELDS;
  const body = filterObject(value, fields, '', removed);

  if (Array.isArray(value.messages) && fields.has('messages')) {
    body.messages = value.messages.map((message, index) =>
      sanitizeMessage(message, `messages[${index}]`, removed));
  }
  if (Array.isArray(value.tools) && fields.has('tools')) {
    body.tools = value.tools
      .map((tool, index) => sanitizeTool(
        tool,
        `tools[${index}]`,
        removed,
        policy === 'v1-chat',
      ))
      .filter((tool): tool is Record<string, unknown> => tool !== undefined);
  }
  if (value.tool_choice !== undefined && fields.has('tool_choice')) {
    body.tool_choice = sanitizeToolChoice(
      value.tool_choice,
      'tool_choice',
      removed,
      policy === 'v1-chat',
    );
  }

  return { value: body, modified: removed.length > 0, removed, details: describeRemoved(value, removed), policy };
}

// Scalar request fields whose short value is safe and useful to show in logs.
// Everything else (prompts, ids, cache keys, metadata) is reported by name/type only.
const VALUE_VISIBLE_KEYS = new Set([
  'reasoning_effort',
  'verbosity',
  'service_tier',
  'parallel_tool_calls',
  'store',
  'temperature',
  'top_p',
  'n',
  'seed',
  'max_tokens',
  'max_completion_tokens',
  'stream',
]);

function describeRemoved(original: Record<string, unknown>, removed: string[]): string[] {
  return removed.map(path => {
    // Replacements ("tool_choice:validated->auto") and nested paths are already self-describing.
    if (path.includes(':') || /[.[]/.test(path)) return path;
    return `${path}=${describeValue(path, original[path])}`;
  });
}

// Small config objects that carry reasoning intent: show their scalar members (e.g.
// `thinking={type:enabled,budget_tokens:2048}`) so a dropped effort/budget is visible in logs.
const PREVIEW_OBJECT_KEYS = new Set(['thinking', 'thinking_config', 'reasoning', 'output_config']);

function describeValue(key: string, value: unknown): string {
  if (PREVIEW_OBJECT_KEYS.has(key) && isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length > 0 && entries.length <= 6 && entries.every(([, v]) =>
      typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && v.length <= 40))) {
      return `{${entries.map(([k, v]) => `${k}:${String(v)}`).join(',')}}`;
    }
  }
  if (VALUE_VISIBLE_KEYS.has(key)
    && (typeof value === 'boolean' || typeof value === 'number'
      || (typeof value === 'string' && value.length <= 40))) {
    return String(value);
  }
  if (Array.isArray(value)) return `<array:${value.length}>`;
  if (value === null) return '<null>';
  return `<${typeof value}>`;
}

function sanitizeMessage(
  value: unknown,
  path: string,
  removed: string[],
): unknown {
  if (!isPlainObject(value)) return value;

  const message = filterObject(value, CHAT_MESSAGE_FIELDS, path, removed);
  if (value.content !== undefined) message.content = sanitizeContent(value.content, `${path}.content`, removed);
  if (Array.isArray(value.tool_calls)) {
    message.tool_calls = value.tool_calls
      .map((toolCall, index) => sanitizeToolCall(toolCall, `${path}.tool_calls[${index}]`, removed))
      .filter((toolCall): toolCall is Record<string, unknown> => toolCall !== undefined);
  }
  if (value.function_call !== undefined) {
    message.function_call = sanitizeFunctionCall(value.function_call, `${path}.function_call`, removed);
  }
  if (isPlainObject(value.audio)) {
    message.audio = filterObject(value.audio, CHAT_MESSAGE_AUDIO_FIELDS, `${path}.audio`, removed);
  }
  return message;
}

function sanitizeContent(value: unknown, path: string, removed: string[]): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value;

  return value.map((part, index) => {
    const partPath = `${path}[${index}]`;
    if (!isPlainObject(part)) return part;
    const content = filterObject(part, CHAT_CONTENT_FIELDS, partPath, removed);
    if (isPlainObject(part.image_url)) {
      content.image_url = filterObject(part.image_url, CHAT_IMAGE_FIELDS, `${partPath}.image_url`, removed);
    }
    if (isPlainObject(part.file)) {
      content.file = filterObject(part.file, CHAT_FILE_FIELDS, `${partPath}.file`, removed);
    }
    if (isPlainObject(part.input_audio)) {
      content.input_audio = filterObject(part.input_audio, CHAT_AUDIO_FIELDS, `${partPath}.input_audio`, removed);
    }
    return content;
  });
}

function sanitizeTool(
  value: unknown,
  path: string,
  removed: string[],
  allowCustom: boolean,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    removed.push(path);
    return undefined;
  }
  if (value.type === 'custom' && allowCustom) {
    const tool = filterObject(value, V1_CHAT_TOOL_FIELDS, path, removed);
    if (isPlainObject(value.custom)) {
      tool.custom = filterObject(value.custom, CHAT_CUSTOM_FIELDS, `${path}.custom`, removed);
    }
    return tool;
  }
  if (value.type !== 'function') {
    removed.push(`${path}.type`);
    return undefined;
  }

  const tool = filterObject(value, CHAT_TOOL_FIELDS, path, removed);
  if (isPlainObject(value.function)) {
    tool.function = filterObject(value.function, CHAT_FUNCTION_FIELDS, `${path}.function`, removed);
  }
  return tool;
}

function sanitizeToolCall(
  value: unknown,
  path: string,
  removed: string[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    removed.push(path);
    return undefined;
  }
  const toolCall = filterObject(value, CHAT_TOOL_CALL_FIELDS, path, removed);
  if (isPlainObject(value.function)) {
    toolCall.function = filterObject(
      value.function,
      CHAT_TOOL_CALL_FUNCTION_FIELDS,
      `${path}.function`,
      removed,
    );
  }
  return toolCall;
}

function sanitizeFunctionCall(
  value: unknown,
  path: string,
  removed: string[],
): unknown {
  return isPlainObject(value)
    ? filterObject(value, CHAT_TOOL_CALL_FUNCTION_FIELDS, path, removed)
    : value;
}

function sanitizeToolChoice(
  value: unknown,
  path: string,
  removed: string[],
  allowCustom: boolean,
): unknown {
  if (typeof value === 'string') {
    // Some clients send a Gemini-native function-calling mode (Copilot CLI sends `validated`
    // for Gemini models). The gateway's chat wire accepts only none/auto/required and answers
    // 400 otherwise, so map any other mode to `auto`, the default when tools are present.
    if (CHAT_TOOL_CHOICE_MODES.has(value)) return value;
    removed.push(`${path}:${value}->auto`);
    return 'auto';
  }
  if (!isPlainObject(value)) return value;
  const fields = allowCustom ? V1_CHAT_TOOL_CHOICE_FIELDS : CHAT_TOOL_CHOICE_FIELDS;
  const choice = filterObject(value, fields, path, removed);
  if (isPlainObject(value.function)) {
    choice.function = filterObject(
      value.function,
      CHAT_TOOL_CHOICE_FUNCTION_FIELDS,
      `${path}.function`,
      removed,
    );
  }
  if (allowCustom && isPlainObject(value.custom)) {
    choice.custom = filterObject(value.custom, new Set(['name']), `${path}.custom`, removed);
  }
  return choice;
}

function filterObject(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  removed: string[],
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(value)) {
    if (!allowed.has(key)) {
      removed.push(path ? `${path}.${key}` : key);
      continue;
    }
    output[key] = childValue;
  }
  return output;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
