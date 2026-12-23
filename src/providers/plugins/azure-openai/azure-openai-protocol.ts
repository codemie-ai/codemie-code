/**
 * Pure protocol conversion helpers for Azure OpenAI compatibility routes.
 *
 * The bridge deliberately reports fields it cannot represent. Callers can
 * choose strict handling without silently changing the meaning of a request.
 */

import { StringDecoder } from 'node:string_decoder';

export interface ProtocolConversion {
  body: Record<string, unknown>;
  unsupported: string[];
  unavailable: string[];
}

export interface AzureUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

export type AzureSseBridgeDirection = 'chat-to-responses' | 'responses-to-chat';

export interface AzureSseToolState {
  id: string;
  callId: string;
  name: string;
  arguments: string;
  responseOutputIndex: number;
  chatToolIndex: number;
  emitted?: boolean;
}

export interface AzureSseTransformState {
  carry: string;
  decoder?: StringDecoder;
  responseId?: string;
  model?: string;
  created?: number;
  responseStarted?: boolean;
  degradedEvents?: string[];
  textItemId?: string;
  textStarted?: boolean;
  textValue?: string;
  toolCalls?: Record<string, AzureSseToolState>;
  usage?: AzureUsage;
  finishReason?: string;
  completed?: boolean;
}

export function convertResponsesRequestToChat(
  input: Record<string, unknown>,
): ProtocolConversion {
  const body: Record<string, unknown> = {};
  const unsupported: string[] = [];
  const unavailable: string[] = [];
  const messages: Array<Record<string, unknown>> = [];

  copyField(input, body, 'model');
  copyField(input, body, 'stream');
  copyField(input, body, 'temperature');
  copyField(input, body, 'top_p');
  if (input.parallel_tool_calls === true) {
    body.parallel_tool_calls = true;
  }
  copyField(input, body, 'service_tier');
  copyField(input, body, 'user');
  copyField(input, body, 'stream_options');

  if (typeof input.instructions === 'string' && input.instructions.trim()) {
    messages.push({ role: 'system', content: input.instructions });
  } else if (input.instructions !== undefined) {
    unsupported.push('instructions');
  }

  if (input.input !== undefined) {
    if (typeof input.input === 'string') {
      messages.push({ role: 'user', content: input.input });
    } else if (Array.isArray(input.input)) {
      input.input.forEach((item, index) => {
        const converted = convertResponsesInputItem(item, `input[${index}]`, unsupported);
        if (!converted) return;
        for (const msg of converted) {
          const prev = messages[messages.length - 1];
          if (
            prev
            && prev.role === 'assistant'
            && msg.role === 'assistant'
            && Array.isArray(msg.tool_calls)
            && msg.content === undefined
          ) {
            const existing = Array.isArray(prev.tool_calls) ? prev.tool_calls : [];
            prev.tool_calls = [...existing, ...msg.tool_calls];
          } else {
            messages.push(msg);
          }
        }
      });
    } else {
      unsupported.push('input');
    }
  }

  if (messages.length > 0) body.messages = messages;

  if (Array.isArray(input.tools)) {
    const tools: unknown[] = [];
    input.tools.forEach((tool, index) => {
      const converted = convertResponsesTool(tool, index, unavailable);
      if (converted) tools.push(converted);
    });
    if (tools.length > 0) body.tools = tools;
  } else if (input.tools !== undefined) {
    unsupported.push('tools');
  }

  if (input.tool_choice !== undefined) {
    const toolChoice = convertResponsesToolChoice(input.tool_choice, unsupported);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
  }

  if (input.max_output_tokens !== undefined) {
    body.max_completion_tokens = input.max_output_tokens;
  }
  if (input.max_completion_tokens !== undefined) {
    body.max_completion_tokens = input.max_completion_tokens;
  }

  if (isRecord(input.reasoning)) {
    if (typeof input.reasoning.effort === 'string') {
      body.reasoning_effort = input.reasoning.effort;
    }
    if (input.reasoning.summary !== undefined && input.reasoning.summary !== 'none') {
      unsupported.push('reasoning.summary');
    }
  } else if (input.reasoning !== undefined && input.reasoning !== null) {
    unsupported.push('reasoning');
  }

  if (input.text !== undefined) {
    const responseFormat = convertResponsesTextToChat(input.text, unsupported);
    if (responseFormat !== undefined) body.response_format = responseFormat;
  }
  if (input.response_format !== undefined) body.response_format = input.response_format;

  for (const field of [
    'previous_response_id',
    'conversation',
    'background',
    'truncation',
    'include',
    'metadata',
    'prompt_cache_retention',
    'max_tool_calls',
  ]) {
    if (input[field] !== undefined && !isEmptyOptionalValue(input[field])) unsupported.push(field);
  }

  if (input.store === true) {
    unsupported.push('store=true');
  }

  return {
    body,
    unsupported: unique(unsupported).sort((a, b) => a.localeCompare(b)),
    unavailable: unique(unavailable).sort((a, b) => a.localeCompare(b)),
  };
}

export function convertChatRequestToResponses(
  input: Record<string, unknown>,
): ProtocolConversion {
  const body: Record<string, unknown> = {};
  const unsupported: string[] = [];
  const responseInput: unknown[] = [];
  const instructions: string[] = [];

  copyField(input, body, 'model');
  copyField(input, body, 'stream');
  copyField(input, body, 'temperature');
  copyField(input, body, 'top_p');
  copyField(input, body, 'parallel_tool_calls');
  copyField(input, body, 'service_tier');
  copyField(input, body, 'user');
  copyField(input, body, 'stream_options');
  body.store = input.store !== undefined ? input.store : false;

  if (Array.isArray(input.messages)) {
    input.messages.forEach((message, index) => {
      const converted = convertChatMessage(message, `messages[${index}]`, instructions, unsupported);
      responseInput.push(...converted);
    });
  } else if (input.messages !== undefined) {
    unsupported.push('messages');
  }

  if (instructions.length > 0) body.instructions = instructions.join('\n\n');
  if (responseInput.length > 0) body.input = responseInput;

  if (Array.isArray(input.tools)) {
    const tools: unknown[] = [];
    input.tools.forEach((tool, index) => {
      const converted = convertChatTool(tool, index, unsupported);
      if (converted) tools.push(converted);
    });
    if (tools.length > 0) body.tools = tools;
  } else if (input.tools !== undefined) {
    unsupported.push('tools');
  }

  if (input.tool_choice !== undefined) {
    const toolChoice = convertChatToolChoice(input.tool_choice, unsupported);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
  }

  if (input.max_completion_tokens !== undefined) {
    body.max_output_tokens = input.max_completion_tokens;
  } else if (input.max_tokens !== undefined) {
    body.max_output_tokens = input.max_tokens;
  }

  if (input.reasoning_effort !== undefined) {
    if (typeof input.reasoning_effort === 'string') {
      body.reasoning = { effort: input.reasoning_effort };
    } else {
      unsupported.push('reasoning_effort');
    }
  }

  if (input.response_format !== undefined) {
    const text = convertChatResponseFormat(input.response_format, unsupported);
    if (text !== undefined) body.text = { format: text };
  }

  for (const field of [
    'frequency_penalty',
    'presence_penalty',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'n',
    'seed',
    'stop',
  ]) {
    if (input[field] !== undefined) unsupported.push(field);
  }

  return {
    body,
    unsupported: unique(unsupported).sort((a, b) => a.localeCompare(b)),
    unavailable: [],
  };
}

export function convertChatResponseToResponses(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const choices = Array.isArray(input.choices) ? input.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(firstChoice.message) ? firstChoice.message : {};
  const output: unknown[] = [];
  const textParts: string[] = [];

  const content = message.content;
  if (content !== null && content !== undefined) {
    const text = contentToText(content);
    if (text) {
      textParts.push(text);
      output.push({
        type: 'message',
        id: `msg_${String(input.id || 'azure')}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      });
    }
  }

  if (Array.isArray(message.tool_calls)) {
    for (const toolCall of message.tool_calls) {
      if (!isRecord(toolCall) || !isRecord(toolCall.function)) continue;
      output.push({
        type: 'function_call',
        id: typeof toolCall.id === 'string' ? toolCall.id : `fc_${String(input.id || 'azure')}`,
        call_id: typeof toolCall.id === 'string' ? toolCall.id : `call_${String(input.id || 'azure')}`,
        name: toolCall.function.name,
        arguments: typeof toolCall.function.arguments === 'string'
          ? toolCall.function.arguments
          : JSON.stringify(toolCall.function.arguments ?? {}),
        status: 'completed',
      });
    }
  }

  const finishReason = typeof firstChoice.finish_reason === 'string'
    ? firstChoice.finish_reason
    : undefined;
  const status = finishReason === 'length' || finishReason === 'content_filter'
    ? 'incomplete'
    : 'completed';
  const result: Record<string, unknown> = {
    id: input.id,
    object: 'response',
    created_at: input.created,
    model: input.model,
    status,
    output,
    output_text: textParts.join(''),
  };

  if (finishReason === 'length' || finishReason === 'content_filter') {
    result.incomplete_details = {
      reason: finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens',
    };
  }

  if (input.usage && isRecord(input.usage)) {
    result.usage = mapChatUsageToResponses(input.usage);
  }

  return result;
}

export function convertResponsesResponseToChat(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const outputItems = Array.isArray(input.output) ? input.output : [];
  const content: string[] = [];
  const toolCalls: unknown[] = [];

  for (const item of outputItems) {
    if (!isRecord(item)) continue;
    if (item.type === 'message') {
      const messageContent = Array.isArray(item.content) ? item.content : [];
      for (const part of messageContent) {
        if (!isRecord(part)) continue;
        if (part.type === 'output_text' && typeof part.text === 'string') content.push(part.text);
        if (part.type === 'refusal' && typeof part.refusal === 'string') content.push(part.refusal);
      }
    }
    if (item.type === 'function_call') {
      toolCalls.push({
        id: typeof item.id === 'string' ? item.id : item.call_id,
        type: 'function',
        function: {
          name: item.name,
          arguments: typeof item.arguments === 'string'
            ? item.arguments
            : JSON.stringify(item.arguments ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: content.length > 0 ? content.join('') : null,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const incompleteReason = isRecord(input.incomplete_details)
    && typeof input.incomplete_details.reason === 'string'
    ? input.incomplete_details.reason
    : undefined;
  const status = input.status === 'incomplete'
    ? incompleteReason === 'content_filter' ? 'content_filter' : 'length'
    : toolCalls.length > 0 ? 'tool_calls' : 'stop';
  const result: Record<string, unknown> = {
    id: input.id,
    object: 'chat.completion',
    created: input.created_at,
    model: input.model,
    choices: [{ index: 0, message, finish_reason: status }],
  };

  if (input.usage && isRecord(input.usage)) {
    result.usage = mapResponsesUsageToChat(input.usage);
  }

  return result;
}

/**
 * Return true only for errors that identify an unavailable operation/route.
 * Azure also uses 404 for missing deployments, so status alone is insufficient.
 */
export function isAzureRouteUnsupported(statusCode: number | undefined, body: string): boolean {
  if (statusCode !== 400 && statusCode !== 404 && statusCode !== 405
    && statusCode !== 422 && statusCode !== 501 && statusCode !== 503) return false;

  const lower = body.toLowerCase();
  const deploymentOrModelError = /deployment\s*(not found|does not exist)|deploymentnotfound|model\s*(not found|does not exist)|modelnotfound/.test(lower);
  if (deploymentOrModelError) return false;

  const routeError = /route\s+is\s+not\s+found|no\s+route|method\s+not\s+allowed|operation\s+(is\s+)?not\s+supported|not\s+implemented|unknown\s+(api\s+)?endpoint|operationnotsupported|does\s+not\s+work\s+with\s+the\s+specified\s+model/.test(lower);
  if (routeError) return true;

  if (statusCode === 404 && /resource\s+not\s+found/.test(lower)) {
    return true;
  }

  const operationUnsupported = /(?:route|endpoint|operation|chat\/completions|responses)(?:\s+api)?[^.\n]*(?:not\s+supported|unsupported|not\s+available)/.test(lower)
    || /(?:model|deployment)[^.\n]*(?:does\s+not\s+support|not\s+support|unsupported)[^.\n]*(?:chat|completions|responses)/.test(lower);
  return operationUnsupported;
}

/** Transform complete SSE events while retaining an incomplete event per request. */
export function transformAzureSseChunk(
  chunk: Buffer,
  direction: AzureSseBridgeDirection,
  state: AzureSseTransformState,
): Buffer {
  const decoder = state.decoder || (state.decoder = new StringDecoder('utf8'));
  const combined = state.carry + decoder.write(chunk);
  const events = combined.split(/\r?\n\r?\n/);
  state.carry = events.pop() || '';

  const transformed = events
    .map(event => transformAzureSseEvent(event, direction, state))
    .join('');
  return Buffer.from(transformed, 'utf-8');
}

/** Flush one final SSE event when the upstream closes without a blank line. */
export function flushAzureSseChunk(
  state: AzureSseTransformState,
  direction: AzureSseBridgeDirection,
): Buffer {
  const tail = state.decoder ? state.decoder.end() : '';
  const pending = state.carry + tail;
  state.carry = '';

  let output = '';
  if (pending) {
    output += transformAzureSseEvent(pending, direction, state);
  }
  if (direction === 'chat-to-responses' && !state.completed && state.finishReason) {
    output += completeResponsesStream(state);
  }
  return output ? Buffer.from(output, 'utf-8') : Buffer.alloc(0);
}

function transformAzureSseEvent(
  event: string,
  direction: AzureSseBridgeDirection,
  state: AzureSseTransformState,
): string {
  const parsed = parseSseEvent(event);
  if (!parsed.data) return `${event}\n\n`;
  if (parsed.data === '[DONE]') {
    return direction === 'chat-to-responses'
      ? completeResponsesStream(state)
      : completeChatStream(state);
  }

  let data: Record<string, unknown>;
  try {
    const parsedData = JSON.parse(parsed.data) as unknown;
    if (!isRecord(parsedData)) return `${event}\n\n`;
    data = parsedData;
  } catch {
    return `${event}\n\n`;
  }

  return direction === 'chat-to-responses'
    ? transformChatEventToResponses(data, state)
    : transformResponsesEvent(parsed.event || '', data, state);
}

function transformChatEventToResponses(
  data: Record<string, unknown>,
  state: AzureSseTransformState,
): string {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  const delta = isRecord(choice.delta) ? choice.delta : {};
  const responseId = typeof data.id === 'string' ? data.id : state.responseId || 'resp_azure';
  state.responseId = responseId;
  if (typeof data.model === 'string') state.model = data.model;
  if (typeof data.created === 'number') state.created = data.created;

  let output = '';
  if (!state.responseStarted) {
    state.responseStarted = true;
    output += formatSseEvent('response.created', {
      type: 'response.created',
      response: buildInProgressResponse(state),
    });
  }

  if (!state.textStarted && typeof delta.content === 'string') {
    state.textStarted = true;
    state.textItemId = state.textItemId || `msg_${responseId}`;
    output += formatSseEvent('response.output_item.added', {
      type: 'response.output_item.added',
      response_id: responseId,
      output_index: 0,
      item: {
        type: 'message',
        id: state.textItemId,
        role: 'assistant',
        status: 'in_progress',
        content: [],
      },
    });
    output += formatSseEvent('response.content_part.added', {
      type: 'response.content_part.added',
      response_id: responseId,
      item_id: state.textItemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  }

  if (state.textStarted) {
    output += emitPendingChatToolCalls(state, responseId);
  }

  if (typeof delta.content === 'string') {
    state.textValue = `${state.textValue || ''}${delta.content}`;
    output += formatSseEvent('response.output_text.delta', {
      type: 'response.output_text.delta',
      response_id: responseId,
      item_id: state.textItemId || `msg_${responseId}`,
      output_index: 0,
      content_index: 0,
      delta: delta.content,
    });
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const toolCall of delta.tool_calls) {
      if (!isRecord(toolCall)) continue;
      const chatToolIndex = typeof toolCall.index === 'number' ? toolCall.index : 0;
      const functionValue = isRecord(toolCall.function) ? toolCall.function : {};
      const tools = state.toolCalls || (state.toolCalls = {});
      const key = String(chatToolIndex);
      const current = tools[key] || {
        id: typeof toolCall.id === 'string' ? toolCall.id : `fc_${responseId}_${chatToolIndex}`,
        callId: typeof toolCall.id === 'string' ? toolCall.id : `call_${responseId}_${chatToolIndex}`,
        name: '',
        arguments: '',
        responseOutputIndex: -1,
        chatToolIndex,
      };
      if (typeof toolCall.id === 'string') current.id = toolCall.id;
      if (typeof functionValue.name === 'string') current.name = functionValue.name;
      const argumentDelta = typeof functionValue.arguments === 'string'
        ? functionValue.arguments
        : '';
      current.arguments += argumentDelta;
      tools[key] = current;

      if (state.textStarted) output += emitChatToolCall(state, current, responseId, argumentDelta);
    }
  }

  if (isRecord(data.usage)) {
    state.usage = mapChatUsageToResponses(data.usage);
  }

  if (typeof choice.finish_reason === 'string') {
    state.finishReason = choice.finish_reason;
    output += emitPendingChatToolCalls(state, responseId);
  }

  return output;
}

function transformResponsesEvent(
  eventName: string | undefined,
  data: Record<string, unknown>,
  state: AzureSseTransformState,
): string {
  const type = eventName || (typeof data.type === 'string' ? data.type : '');
  if (type === 'response.created') {
    const response = isRecord(data.response) ? data.response : data;
    if (typeof response.id === 'string') state.responseId = response.id;
    if (typeof response.model === 'string') state.model = response.model;
    return '';
  }

  if (type === 'response.output_item.added') {
    const item = isRecord(data.item) ? data.item : {};
    if (item.type === 'function_call') {
      const responseOutputIndex = typeof data.output_index === 'number'
        ? data.output_index
        : Object.keys(state.toolCalls || {}).length;
      const tools = state.toolCalls || (state.toolCalls = {});
      const key = String(responseOutputIndex);
      const current = tools[key] || {
        id: typeof item.id === 'string' ? item.id : `fc_${responseOutputIndex}`,
        callId: typeof item.call_id === 'string' ? item.call_id : `call_${responseOutputIndex}`,
        name: typeof item.name === 'string' ? item.name : '',
        arguments: '',
        responseOutputIndex,
        chatToolIndex: nextChatToolIndex(state),
      };
      if (typeof item.id === 'string') current.id = item.id;
      if (typeof item.call_id === 'string') current.callId = item.call_id;
      if (typeof item.name === 'string') current.name = item.name;
      tools[key] = current;
    } else if (item.type !== 'message') {
      markSseDegradation(state, `${type}:item=${String(item.type || 'unknown')}`);
    }
    return '';
  }

  if (type === 'response.in_progress' || type === 'response.queued') return '';

  if (type === 'response.content_part.added' || type === 'response.content_part.done') {
    const part = isRecord(data.part) ? data.part : {};
    if (part.type === 'output_text' || part.type === 'refusal') return '';
    markSseDegradation(state, `${type}:part=${String(part.type || 'unknown')}`);
    return '';
  }

  if (type === 'response.output_item.done') {
    const item = isRecord(data.item) ? data.item : {};
    if (item.type === 'message' || item.type === 'function_call') return '';
    markSseDegradation(state, `${type}:item=${String(item.type || 'unknown')}`);
    return '';
  }

  if (type === 'response.output_text.delta') {
    const delta = typeof data.delta === 'string' ? data.delta : '';
    if (!delta) return '';
    state.responseId = typeof data.response_id === 'string' ? data.response_id : state.responseId;
    state.textStarted = true;
    state.textValue = `${state.textValue || ''}${delta}`;
    return formatChatChunk(state, {
      role: state.textValue === delta ? 'assistant' : undefined,
      content: delta,
    }, null);
  }

  if (type === 'response.refusal.delta') {
    const delta = typeof data.delta === 'string' ? data.delta : '';
    if (!delta) return '';
    state.responseId = typeof data.response_id === 'string' ? data.response_id : state.responseId;
    return formatChatChunk(state, { refusal: delta }, null);
  }

  if (type === 'response.output_text.done'
    || type === 'response.refusal.done'
    || type === 'response.function_call_arguments.done') {
    return '';
  }

  if (type === 'response.output_text.annotation.added'
    || type.startsWith('response.reasoning_')) {
    markSseDegradation(state, type);
    return '';
  }

  if (type === 'response.function_call_arguments.delta') {
    const responseOutputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
    const tools = state.toolCalls || (state.toolCalls = {});
    const key = String(responseOutputIndex);
    const current = tools[key] || {
      id: typeof data.item_id === 'string' ? data.item_id : `fc_${responseOutputIndex}`,
      callId: `call_${responseOutputIndex}`,
      name: '',
      arguments: '',
      responseOutputIndex,
      chatToolIndex: nextChatToolIndex(state),
    };
    const delta = typeof data.delta === 'string' ? data.delta : '';
    current.arguments += delta;
    tools[key] = current;
    return formatChatChunk(state, {
      tool_calls: [{
        index: current.chatToolIndex,
        id: current.id,
        type: 'function',
        function: {
          name: current.name || undefined,
          arguments: delta,
        },
      }],
    }, null);
  }

  if (type === 'response.completed' || type === 'response.incomplete') {
    const response = isRecord(data.response) ? data.response : data;
    if (typeof response.id === 'string') state.responseId = response.id;
    if (typeof response.model === 'string') state.model = response.model;
    const responseWithStatus = type === 'response.incomplete' && response.status === undefined
      ? { ...response, status: 'incomplete' }
      : response;
    state.finishReason = getResponsesChatFinishReason(responseWithStatus);
    const usage = isRecord(response.usage) ? mapResponsesUsageToChat(response.usage) : undefined;
    const result = formatChatChunk(state, {}, state.finishReason, usage);
    state.completed = true;
    return `${result}data: [DONE]\n\n`;
  }

  if (type === 'response.failed' || type === 'error') {
    state.completed = true;
    const nestedError = isRecord(data.response) && isRecord(data.response.error)
      ? data.response.error
      : undefined;
    const error = isRecord(data.error) ? data.error : nestedError ?? data;
    const message = typeof error.message === 'string' ? error.message : 'Azure Responses request failed';
    const errorBody = {
      error: {
        message,
        type: typeof error.type === 'string' ? error.type : 'server_error',
        ...(typeof error.code === 'string' ? { code: error.code } : {}),
      },
    };
    return `data: ${JSON.stringify(errorBody)}\n\ndata: [DONE]\n\n`;
  }

  markSseDegradation(state, type || 'unknown');
  return '';
}

function markSseDegradation(state: AzureSseTransformState, eventType: string): void {
  const events = state.degradedEvents || (state.degradedEvents = []);
  if (!events.includes(eventType)) events.push(eventType);
}

function directionallyCompleteResponses(state: AzureSseTransformState): string {
  if (state.completed) return '';
  state.completed = true;
  const responseId = state.responseId || 'resp_azure';
  let output = '';
  if (state.textStarted) {
    output += formatSseEvent('response.output_text.done', {
      type: 'response.output_text.done',
      response_id: responseId,
      item_id: state.textItemId || `msg_${responseId}`,
      output_index: 0,
      content_index: 0,
      text: state.textValue || '',
    });
    output += formatSseEvent('response.content_part.done', {
      type: 'response.content_part.done',
      response_id: responseId,
      item_id: state.textItemId || `msg_${responseId}`,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: state.textValue || '', annotations: [] },
    });
    output += formatSseEvent('response.output_item.done', {
      type: 'response.output_item.done',
      response_id: responseId,
      output_index: 0,
      item: {
        type: 'message',
        id: state.textItemId || `msg_${responseId}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: state.textValue || '', annotations: [] }],
      },
    });
  }
  for (const tool of Object.values(state.toolCalls || {})) {
    const outputIndex = getResponsesToolOutputIndex(state, tool);
    output += formatSseEvent('response.function_call_arguments.done', {
      type: 'response.function_call_arguments.done',
      response_id: responseId,
      item_id: tool.id,
      output_index: outputIndex,
      arguments: tool.arguments,
    });
    output += formatSseEvent('response.output_item.done', {
      type: 'response.output_item.done',
      response_id: responseId,
      output_index: outputIndex,
      item: {
        type: 'function_call',
        id: tool.id,
        call_id: tool.callId,
        name: tool.name,
        arguments: tool.arguments,
        status: 'completed',
      },
    });
  }
  output += formatSseEvent('response.completed', {
    type: 'response.completed',
    response: buildCompletedResponse(state),
  });
  return output;
}

function completeResponsesStream(state: AzureSseTransformState): string {
  return emitPendingChatToolCalls(state, state.responseId || 'resp_azure')
    + directionallyCompleteResponses(state);
}

function getResponsesToolOutputIndex(state: AzureSseTransformState, tool: AzureSseToolState): number {
  if (tool.responseOutputIndex < 0) {
    tool.responseOutputIndex = state.textStarted ? tool.chatToolIndex + 1 : tool.chatToolIndex;
  }
  return tool.responseOutputIndex;
}

function nextChatToolIndex(state: AzureSseTransformState): number {
  const indexes = Object.values(state.toolCalls || {})
    .map(tool => tool.chatToolIndex)
    .filter(index => Number.isInteger(index));
  return indexes.length > 0 ? Math.max(...indexes) + 1 : 0;
}

function getResponsesChatFinishReason(response: Record<string, unknown>): string {
  if (response.status === 'incomplete') {
    const details = isRecord(response.incomplete_details) ? response.incomplete_details : {};
    return details.reason === 'content_filter' ? 'content_filter' : 'length';
  }
  return hasToolCalls(response.output) ? 'tool_calls' : 'stop';
}

function emitPendingChatToolCalls(state: AzureSseTransformState, responseId: string): string {
  return Object.values(state.toolCalls || {})
    .filter(tool => !tool.emitted)
    .map(tool => emitChatToolCall(state, tool, responseId, tool.arguments))
    .join('');
}

function emitChatToolCall(
  state: AzureSseTransformState,
  tool: AzureSseToolState,
  responseId: string,
  argumentDelta: string,
): string {
  let output = '';
  const outputIndex = getResponsesToolOutputIndex(state, tool);

  if (!tool.emitted) {
    tool.emitted = true;
    output += formatSseEvent('response.output_item.added', {
      type: 'response.output_item.added',
      response_id: responseId,
      output_index: outputIndex,
      item: {
        type: 'function_call',
        id: tool.id,
        call_id: tool.callId,
        name: tool.name,
        arguments: '',
        status: 'in_progress',
      },
    });
  }

  if (argumentDelta) {
    output += formatSseEvent('response.function_call_arguments.delta', {
      type: 'response.function_call_arguments.delta',
      response_id: responseId,
      item_id: tool.id,
      output_index: outputIndex,
      delta: argumentDelta,
    });
  }

  return output;
}

function completeChatStream(state: AzureSseTransformState): string {
  if (state.completed) return '';
  state.completed = true;
  const finishReason = state.finishReason || (Object.keys(state.toolCalls || {}).length > 0 ? 'tool_calls' : 'stop');
  return `${formatChatChunk(state, {}, finishReason)}data: [DONE]\n\n`;
}

function buildInProgressResponse(state: AzureSseTransformState): Record<string, unknown> {
  return {
    id: state.responseId || 'resp_azure',
    object: 'response',
    created_at: state.created || Math.floor(Date.now() / 1000),
    model: state.model,
    status: 'in_progress',
    output: [],
  };
}

function buildCompletedResponse(state: AzureSseTransformState): Record<string, unknown> {
  const output: unknown[] = [];
  if (state.textStarted) {
    output.push({
      type: 'message',
      id: state.textItemId || `msg_${state.responseId || 'azure'}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: state.textValue || '', annotations: [] }],
    });
  }
  for (const tool of Object.values(state.toolCalls || {})) {
    output.push({
      type: 'function_call',
      id: tool.id,
      call_id: tool.callId,
      name: tool.name,
      arguments: tool.arguments,
      status: 'completed',
    });
  }
  return {
    id: state.responseId || 'resp_azure',
    object: 'response',
    created_at: state.created || Math.floor(Date.now() / 1000),
    model: state.model,
    status: state.finishReason === 'length' || state.finishReason === 'content_filter'
      ? 'incomplete'
      : 'completed',
    output,
    output_text: state.textValue || '',
    ...(state.usage ? { usage: state.usage } : {}),
    ...(state.finishReason === 'length' || state.finishReason === 'content_filter'
      ? {
        incomplete_details: {
          reason: state.finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens',
        },
      }
      : {}),
  };
}

function formatChatChunk(
  state: AzureSseTransformState,
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: Record<string, unknown>,
): string {
  const body: Record<string, unknown> = {
    id: state.responseId || 'chatcmpl_azure',
    object: 'chat.completion.chunk',
    created: state.created || Math.floor(Date.now() / 1000),
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) body.usage = usage;
  return `data: ${JSON.stringify(body)}\n\n`;
}

function hasToolCalls(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => isRecord(item) && item.type === 'function_call');
}

function parseSseEvent(event: string): { event?: string; data?: string } {
  const lines = event.split(/\r?\n/);
  let eventName: string | undefined;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
    if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
  }
  return { event: eventName, data: dataLines.length > 0 ? dataLines.join('\n') : undefined };
}

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function convertResponsesInputItem(
  value: unknown,
  path: string,
  unsupported: string[],
): Array<Record<string, unknown>> | undefined {
  if (!isRecord(value)) {
    unsupported.push(path);
    return undefined;
  }

  if (value.type === 'message' || value.role) {
    const role = typeof value.role === 'string' ? value.role : 'user';
    const content = convertResponsesContentToChat(value.content, `${path}.content`, unsupported);
    return [{ role, content }];
  }

  if (value.type === 'function_call_output') {
    if (typeof value.call_id !== 'string' || !value.call_id.trim()) {
      unsupported.push(`${path}.call_id`);
      return undefined;
    }
    return [{
      role: 'tool',
      tool_call_id: value.call_id,
      content: contentToText(value.output),
    }];
  }

  if (value.type === 'function_call') {
    const callId = typeof value.call_id === 'string' && value.call_id.trim()
      ? value.call_id
      : typeof value.id === 'string' && value.id.trim()
        ? value.id
        : undefined;
    if (!callId) {
      unsupported.push(`${path}.call_id`);
      return undefined;
    }
    return [{
      role: 'assistant',
      tool_calls: [{
        id: callId,
        type: 'function',
        function: {
          name: value.name,
          arguments: typeof value.arguments === 'string'
            ? value.arguments
            : JSON.stringify(value.arguments ?? {}),
        },
      }],
    }];
  }

  unsupported.push(path);
  return undefined;
}

function convertResponsesTool(
  value: unknown,
  index: number,
  unavailable: string[],
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    unavailable.push(`tools[${index}]`);
    return undefined;
  }
  if (value.type !== 'function') {
    unavailable.push(`tools[${index}].type=${String(value.type)}`);
    return undefined;
  }

  const functionValue = isRecord(value.function) ? value.function : value;
  const fn: Record<string, unknown> = {};
  for (const field of ['name', 'description', 'parameters', 'strict']) {
    if (functionValue[field] !== undefined) fn[field] = functionValue[field];
  }
  return { type: 'function', function: fn };
}

function convertResponsesToolChoice(
  value: unknown,
  unsupported: string[],
): unknown {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) {
    unsupported.push('tool_choice');
    return undefined;
  }
  if (value.type === 'function' && typeof value.name === 'string') {
    return { type: 'function', function: { name: value.name } };
  }
  unsupported.push('tool_choice');
  return undefined;
}

function convertResponsesTextToChat(value: unknown, unsupported: string[]): unknown {
  if (!isRecord(value) || !isRecord(value.format)) {
    unsupported.push('text');
    return undefined;
  }

  if (value.format.type === 'text' || value.format.type === 'json_object') {
    return { type: value.format.type };
  }
  if (value.format.type !== 'json_schema') {
    unsupported.push('text.format');
    return undefined;
  }

  const jsonSchema: Record<string, unknown> = {};
  for (const field of ['name', 'description', 'schema', 'strict']) {
    if (value.format[field] !== undefined) jsonSchema[field] = value.format[field];
  }
  if (!isValidJsonSchemaName(jsonSchema.name) || !isRecord(jsonSchema.schema)) {
    unsupported.push('text.format.json_schema');
    return undefined;
  }

  return { type: 'json_schema', json_schema: jsonSchema };
}

function convertChatMessage(
  value: unknown,
  path: string,
  instructions: string[],
  unsupported: string[],
): Array<Record<string, unknown>> {
  if (!isRecord(value) || typeof value.role !== 'string') {
    unsupported.push(path);
    return [];
  }

  const role = value.role;
  if (role === 'system' || role === 'developer') {
    const text = contentToText(value.content);
    if (text) instructions.push(text);
    return [];
  }

  if (role === 'tool') {
    if (typeof value.tool_call_id !== 'string' || !value.tool_call_id.trim()) {
      unsupported.push(`${path}.tool_call_id`);
      return [];
    }
    return [{
      type: 'function_call_output',
      call_id: value.tool_call_id,
      output: contentToText(value.content),
    }];
  }

  if (role !== 'user' && role !== 'assistant') {
    unsupported.push(`${path}.role=${role}`);
    return [];
  }

  const result: Array<Record<string, unknown>> = [];
  if (value.content !== undefined && value.content !== null) {
    result.push({
      type: 'message',
      role,
      content: convertChatContentToResponses(value.content, `${path}.content`, unsupported),
    });
  }

  if (Array.isArray(value.tool_calls)) {
    for (const [toolIndex, toolCall] of value.tool_calls.entries()) {
      if (!isRecord(toolCall) || !isRecord(toolCall.function)) {
        unsupported.push(`${path}.tool_calls[${toolIndex}]`);
        continue;
      }
      if (typeof toolCall.id !== 'string' || !toolCall.id.trim()) {
        unsupported.push(`${path}.tool_calls[${toolIndex}].id`);
        continue;
      }
      result.push({
        type: 'function_call',
        call_id: toolCall.id,
        name: toolCall.function.name,
        arguments: typeof toolCall.function.arguments === 'string'
          ? toolCall.function.arguments
          : JSON.stringify(toolCall.function.arguments ?? {}),
      });
    }
  }

  if (isRecord(value.function_call)) {
    if (typeof value.function_call.id !== 'string' || !value.function_call.id.trim()) {
      unsupported.push(`${path}.function_call.id`);
      return result;
    }
    result.push({
      type: 'function_call',
      call_id: value.function_call.id,
      name: value.function_call.name,
      arguments: typeof value.function_call.arguments === 'string'
        ? value.function_call.arguments
        : JSON.stringify(value.function_call.arguments ?? {}),
    });
  }

  return result;
}

function convertChatTool(
  value: unknown,
  index: number,
  unsupported: string[],
): Record<string, unknown> | undefined {
  if (!isRecord(value) || value.type !== 'function') {
    unsupported.push(`tools[${index}]`);
    return undefined;
  }
  if (!isRecord(value.function)) {
    unsupported.push(`tools[${index}].function`);
    return undefined;
  }
  return {
    type: 'function',
    ...value.function,
  };
}

function convertChatToolChoice(value: unknown, unsupported: string[]): unknown {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) {
    unsupported.push('tool_choice');
    return undefined;
  }
  if (value.type === 'function' && isRecord(value.function) && typeof value.function.name === 'string') {
    return { type: 'function', name: value.function.name };
  }
  unsupported.push('tool_choice');
  return undefined;
}

function convertChatResponseFormat(value: unknown, unsupported: string[]): unknown {
  if (!isRecord(value) || typeof value.type !== 'string') {
    unsupported.push('response_format');
    return undefined;
  }
  if (value.type === 'json_object' || value.type === 'text') return { type: value.type };
  if (value.type === 'json_schema' && isRecord(value.json_schema)) {
    return convertResponsesFormat({
      type: 'json_schema',
      ...value.json_schema,
    }, unsupported);
  }
  unsupported.push('response_format');
  return undefined;
}

function convertResponsesFormat(value: Record<string, unknown>, unsupported: string[]): unknown {
  if (value.type === 'text' || value.type === 'json_object') return value;
  if (value.type === 'json_schema') {
    const result: Record<string, unknown> = { type: 'json_schema' };
    for (const field of ['name', 'description', 'schema', 'strict']) {
      if (value[field] !== undefined) result[field] = value[field];
    }
    if (!isValidJsonSchemaName(result.name) || !isRecord(result.schema)) {
      unsupported.push('response_format.json_schema');
      return undefined;
    }
    return result;
  }
  unsupported.push('response_format');
  return undefined;
}

function convertResponsesContentToChat(
  value: unknown,
  path: string,
  unsupported: string[],
): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    unsupported.push(path);
    return '';
  }

  const parts: unknown[] = [];
  for (const [index, part] of value.entries()) {
    if (!isRecord(part)) {
      unsupported.push(`${path}[${index}]`);
      continue;
    }
    if (part.type === 'input_text' || part.type === 'output_text') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'input_image' && typeof part.image_url === 'string') {
      parts.push({ type: 'image_url', image_url: { url: part.image_url } });
    } else {
      unsupported.push(`${path}[${index}].type=${String(part.type)}`);
    }
  }
  if (parts.length === 1 && isRecord(parts[0]) && parts[0].type === 'text') {
    return parts[0].text;
  }
  return parts;
}

function convertChatContentToResponses(
  value: unknown,
  path: string,
  unsupported: string[],
): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    unsupported.push(path);
    return '';
  }

  const parts: unknown[] = [];
  for (const [index, part] of value.entries()) {
    if (!isRecord(part)) {
      unsupported.push(`${path}[${index}]`);
      continue;
    }
    if (part.type === 'text' || part.type === 'input_text') {
      parts.push({ type: 'input_text', text: part.text });
    } else if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      parts.push({ type: 'input_image', image_url: part.image_url.url });
    } else {
      unsupported.push(`${path}[${index}].type=${String(part.type)}`);
    }
  }
  return parts;
}

function mapChatUsageToResponses(value: Record<string, unknown>): AzureUsage {
  const inputTokens = numberOrZero(value.prompt_tokens);
  const outputTokens = numberOrZero(value.completion_tokens);
  const result: AzureUsage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: numberOrZero(value.total_tokens) || inputTokens + outputTokens,
  };
  if (isRecord(value.prompt_tokens_details) && value.prompt_tokens_details.cached_tokens !== undefined) {
    result.input_tokens_details = { cached_tokens: numberOrZero(value.prompt_tokens_details.cached_tokens) };
  }
  if (isRecord(value.completion_tokens_details) && value.completion_tokens_details.reasoning_tokens !== undefined) {
    result.output_tokens_details = { reasoning_tokens: numberOrZero(value.completion_tokens_details.reasoning_tokens) };
  }
  return result;
}

function mapResponsesUsageToChat(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    prompt_tokens: numberOrZero(value.input_tokens),
    completion_tokens: numberOrZero(value.output_tokens),
    total_tokens: numberOrZero(value.total_tokens),
  };
  if (isRecord(value.input_tokens_details)) {
    result.prompt_tokens_details = value.input_tokens_details;
  }
  if (isRecord(value.output_tokens_details)) {
    result.completion_tokens_details = value.output_tokens_details;
  }
  return result;
}

function copyField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  field: string,
): void {
  if (source[field] !== undefined) target[field] = source[field];
}

function contentToText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value.map(contentToText).join('');
  }
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.refusal === 'string') return value.refusal;
  }
  return JSON.stringify(value);
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function isEmptyOptionalValue(value: unknown): boolean {
  return value === null
    || (Array.isArray(value) && value.length === 0)
    || value === false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidJsonSchemaName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
