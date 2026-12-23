import { describe, expect, it } from 'vitest';
import {
  convertChatRequestToResponses,
  convertChatResponseToResponses,
  convertResponsesRequestToChat,
  convertResponsesResponseToChat,
  isAzureRouteUnsupported,
  flushAzureSseChunk,
  transformAzureSseChunk,
  type AzureSseTransformState,
} from '../azure-openai-protocol.js';
import { applyAzureOpenAIWirePolicy } from '../azure-openai-sanitizer.js';

describe('Azure OpenAI protocol bridge', () => {
  describe('Responses request to Chat request', () => {
    it('maps messages, function tools, tool results, reasoning, and output limits', () => {
      const result = convertResponsesRequestToChat({
        model: 'deployment-a',
        instructions: 'Be concise.',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Read this file.' }],
          },
          {
            type: 'function_call_output',
            call_id: 'call-1',
            output: 'file contents',
          },
        ],
        tools: [{
          type: 'function',
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: {} },
          strict: true,
        }],
        tool_choice: { type: 'function', name: 'read_file' },
        reasoning: { effort: 'high' },
        max_output_tokens: 512,
        stream: false,
      });

      expect(result.unsupported).toEqual([]);
      expect(result.body).toEqual({
        model: 'deployment-a',
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Read this file.' },
          { role: 'tool', tool_call_id: 'call-1', content: 'file contents' },
        ],
        tools: [{
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: {} },
            strict: true,
          },
        }],
        tool_choice: { type: 'function', function: { name: 'read_file' } },
        reasoning_effort: 'high',
        max_completion_tokens: 512,
        stream: false,
      });
    });

    it('reports Responses-only state and hosted tools instead of dropping them', () => {
      const result = convertResponsesRequestToChat({
        model: 'deployment-a',
        input: 'hello',
        previous_response_id: 'resp-1',
        tools: [{ type: 'web_search_preview' }],
      });

        expect(result.unsupported).toEqual(['previous_response_id']);
        expect(result.unavailable).toEqual(['tools[0].type=web_search_preview']);
    });

    it('omits an explicitly disabled reasoning summary and empty include without losing reasoning effort', () => {
      const result = convertResponsesRequestToChat({
        model: 'deployment-a',
        input: 'hello',
        reasoning: { effort: 'high', summary: 'none' },
        include: [],
      });

      expect(result.unsupported).toEqual([]);
      expect(result.body).toEqual({
        model: 'deployment-a',
        messages: [{ role: 'user', content: 'hello' }],
        reasoning_effort: 'high',
      });
    });

    it.each(['auto', 'concise', 'detailed', null, false, 'NONE'])('still rejects a requested or invalid reasoning summary %s', (summary) => {
      const result = convertResponsesRequestToChat({ input: 'hello', reasoning: { summary } });

      expect(result.unsupported).toEqual(['reasoning.summary']);
    });

    it.each([
      { include: ['reasoning.encrypted_content'] },
      { include: ['message.output_text.logprobs'] },
      { include: ['unknown'] },
    ])('still rejects a nonempty include request %j even with summary disabled', ({ include }) => {
      const result = convertResponsesRequestToChat({
        input: 'hello', reasoning: { summary: 'none' }, include,
      });

      expect(result.unsupported).toEqual(['include']);
    });

      it('keeps Codex optional fields from blocking a classic function-tool bridge', () => {
        const result = convertResponsesRequestToChat({
          model: 'deployment-a',
          input: 'hello',
          include: [],
          reasoning: null,
          parallel_tool_calls: false,
          prompt_cache_key: 'session-key',
          store: false,
          client_metadata: { source: 'codex' },
          tools: [
            { type: 'function', name: 'shell_command', parameters: { type: 'object' } },
            { type: 'namespace', name: 'multi_agent_v1' },
            { type: 'web_search' },
          ],
        });

        expect(result.unsupported).toEqual([]);
        expect(result.unavailable).toEqual([
          'tools[1].type=namespace',
          'tools[2].type=web_search',
        ]);
        expect(result.body).toMatchObject({
          model: 'deployment-a',
          messages: [{ role: 'user', content: 'hello' }],
          tools: [{ type: 'function', function: { name: 'shell_command' } }],
        });
        expect(result.body.include).toBeUndefined();
        expect(result.body.reasoning_effort).toBeUndefined();
        expect(result.body.parallel_tool_calls).toBeUndefined();
        expect(result.body.prompt_cache_key).toBeUndefined();
        expect(result.body.client_metadata).toBeUndefined();
      });

      it('rejects Responses tool output and calls without identifiers', () => {
        const result = convertResponsesRequestToChat({
          model: 'deployment-a',
          input: [
            { type: 'function_call_output', output: 'done' },
            { type: 'function_call', name: 'finish', arguments: '{}' },
          ],
        });

        expect(result.unsupported).toEqual(['input[0].call_id', 'input[1].call_id']);
        expect(result.body.messages).toBeUndefined();
      });
  });

  describe('Chat request to Responses request', () => {
    it('maps system messages, content parts, function tools, and output limits', () => {
      const result = convertChatRequestToResponses({
        model: 'deployment-b',
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
          { role: 'tool', tool_call_id: 'call-2', content: 'done' },
        ],
        tools: [{
          type: 'function',
          function: {
            name: 'finish',
            description: 'Finish work',
            parameters: { type: 'object', properties: {} },
          },
        }],
        reasoning_effort: 'medium',
        max_completion_tokens: 256,
        stream: true,
      });

      expect(result.unsupported).toEqual([]);
      expect(result.body).toEqual({
        model: 'deployment-b',
        instructions: 'Be concise.',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
          { type: 'function_call_output', call_id: 'call-2', output: 'done' },
        ],
        tools: [{
          type: 'function',
          name: 'finish',
          description: 'Finish work',
          parameters: { type: 'object', properties: {} },
        }],
        reasoning: { effort: 'medium' },
        max_output_tokens: 256,
        store: false,
        stream: true,
      });
    });

    it('rejects Chat tool messages and calls without identifiers', () => {
      const result = convertChatRequestToResponses({
        model: 'deployment-b',
        messages: [
          { role: 'tool', content: 'done' },
          {
            role: 'assistant',
            tool_calls: [{ type: 'function', function: { name: 'finish', arguments: '{}' } }],
          },
          {
            role: 'assistant',
            function_call: { name: 'finish', arguments: '{}' },
          },
        ],
      });

      expect(result.unsupported).toEqual([
        'messages[0].tool_call_id',
        'messages[1].tool_calls[0].id',
        'messages[2].function_call.id',
      ]);
    });
  });

  describe('non-streaming responses', () => {
    it('maps a Chat completion into a Responses response', () => {
      const result = convertChatResponseToResponses({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1700000000,
        model: 'deployment-a',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'Done.' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });

      expect(result).toMatchObject({
        id: 'chatcmpl-1',
        object: 'response',
        model: 'deployment-a',
        output_text: 'Done.',
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      });
      expect(result.output).toEqual([
        expect.objectContaining({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
        }),
      ]);
    });

    it('preserves a Chat content-filter finish reason', () => {
      const result = convertChatResponseToResponses({
        id: 'chat-filtered',
        object: 'chat.completion',
        created: 1700000000,
        model: 'deployment-a',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: null },
          finish_reason: 'content_filter',
        }],
      });

      expect(result.status).toBe('incomplete');
      expect(result.incomplete_details).toEqual({ reason: 'content_filter' });
    });

    it('maps a Responses message and function call into a Chat completion', () => {
      const result = convertResponsesResponseToChat({
        id: 'resp-1',
        object: 'response',
        created_at: 1700000000,
        model: 'deployment-b',
        output: [
          {
            type: 'message',
            id: 'msg-1',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Calling a tool.' }],
          },
          {
            type: 'function_call',
            id: 'fc-1',
            call_id: 'call-3',
            name: 'finish',
            arguments: '{}',
          },
        ],
        usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 },
      });

      expect(result).toMatchObject({
        id: 'resp-1',
        object: 'chat.completion',
        model: 'deployment-b',
        usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
      });
      expect(result.choices[0].message).toEqual({
        role: 'assistant',
        content: 'Calling a tool.',
        tool_calls: [{
          id: 'fc-1',
          type: 'function',
          function: { name: 'finish', arguments: '{}' },
        }],
      });
    });

    it('preserves a Responses content-filter status in the Chat finish reason', () => {
      const result = convertResponsesResponseToChat({
        id: 'resp-filtered',
        object: 'response',
        created_at: 1700000000,
        model: 'deployment-a',
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
      });

      expect(result.choices[0].finish_reason).toBe('content_filter');
    });
  });

  describe('route fallback classification', () => {
    it('accepts an explicit route-not-found response', () => {
      expect(isAzureRouteUnsupported(404, '{"message":"Route is not found"}')).toBe(true);
      expect(isAzureRouteUnsupported(405, 'Method Not Allowed for /responses')).toBe(true);
    });

    it('recognizes the Azure OperationNotSupported wording', () => {
      expect(isAzureRouteUnsupported(400, '{"error":{"code":"OperationNotSupported","message":"The chatCompletion operation does not work with the specified model, gpt-x. Please choose different model and try again."}}')).toBe(true);
      expect(isAzureRouteUnsupported(400, '{"error":{"message":"The responses operation does not work with the specified model"}}')).toBe(true);
    });

    it('recognizes stock Azure 404 Resource not found as route-unsupported', () => {
      expect(isAzureRouteUnsupported(404, '{"error":{"code":"404","message":"Resource not found"}}')).toBe(true);
    });

    it('does not hide deployment, model, authentication, or body errors', () => {
      expect(isAzureRouteUnsupported(404, '{"code":"DeploymentNotFound"}')).toBe(false);
      expect(isAzureRouteUnsupported(404, 'The model deployment does not exist')).toBe(false);
      expect(isAzureRouteUnsupported(400, 'Invalid request body')).toBe(false);
      expect(isAzureRouteUnsupported(401, 'Route is not found')).toBe(false);
    });
  });

  describe('streaming', () => {
    it('converts Chat deltas and terminal DONE into Responses events', () => {
      const state: AzureSseTransformState = { carry: '' };
      const chunk = Buffer.from(
        'data: {"id":"chat-1","object":"chat.completion.chunk","model":"deployment-a","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n' +
        'data: {"id":"chat-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
        'utf-8',
      );

      const output = transformAzureSseChunk(chunk, 'chat-to-responses', state).toString('utf-8');

      expect(output).toContain('event: response.output_text.delta');
      expect(output).toContain('"delta":"Hi"');
      expect(output).toContain('event: response.completed');
      expect(output).not.toContain('data: [DONE]');
    });

    it('converts Responses text events into Chat chunks and emits DONE', () => {
      const state: AzureSseTransformState = { carry: '' };
      const chunk = Buffer.from(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-1","model":"deployment-b"}}\n\n' +
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","response_id":"resp-1","delta":"Hello"}\n\n' +
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-1","model":"deployment-b","status":"completed"}}\n\n',
        'utf-8',
      );

      const output = transformAzureSseChunk(chunk, 'responses-to-chat', state).toString('utf-8');

      expect(output).toContain('"object":"chat.completion.chunk"');
      expect(output).toContain('"content":"Hello"');
      expect(output).toContain('"finish_reason":"stop"');
      expect(output).toContain('data: [DONE]');
    });

    it('converts Responses refusal deltas into Chat refusal deltas', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'event: response.refusal.delta\ndata: {"type":"response.refusal.delta","response_id":"resp-refusal","delta":"No access"}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        state,
      ).toString('utf-8');

      expect(output).toContain('"refusal":"No access"');
      expect(state.degradedEvents).toBeUndefined();
    });

    it('marks unsupported Responses SSE events instead of dropping them silently', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"internal"}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        state,
      ).toString('utf-8');

      expect(output).toBe('');
      expect(state.degradedEvents).toEqual(['response.reasoning_summary_text.delta']);
    });

    it('converts a failed Responses stream into a Chat error and DONE', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'event: response.failed\ndata: {"type":"response.failed","error":{"type":"invalid_request_error","code":"bad_request","message":"Rejected"}}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        state,
      ).toString('utf-8');

      expect(output).toContain('"type":"invalid_request_error"');
      expect(output).toContain('"code":"bad_request"');
      expect(output).toContain('data: [DONE]');
      expect(output).not.toContain('event: error');
    });

    it('buffers an incomplete SSE event until the next chunk', () => {
      const state: AzureSseTransformState = { carry: '' };
      const first = transformAzureSseChunk(
        Buffer.from('data: {"id":"chat-2","choices":[{"delta":{"content":"split"}', 'utf-8'),
        'chat-to-responses',
        state,
      );
      const second = transformAzureSseChunk(
        Buffer.from(',"finish_reason":null}]}\n\n', 'utf-8'),
        'chat-to-responses',
        state,
      );

      expect(first).toHaveLength(0);
      expect(second.toString('utf-8')).toContain('"delta":"split"');
      expect(state.carry).toBe('');
    });

    it('converts Chat tool-call deltas into Responses function-call events', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'data: {"id":"chat-tool","model":"deployment-a","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"finish","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          'data: [DONE]\n\n',
          'utf-8',
        ),
        'chat-to-responses',
        state,
      ).toString('utf-8');

      expect(output).toContain('response.output_item.added');
      expect(output).toContain('response.function_call_arguments.delta');
      expect(output).toContain('"call_id":"call-1"');
      expect(output).toContain('response.completed');
    });

    it('emits one response.created and orders text before tool calls', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'data: {"id":"chat-order","model":"deployment-a","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"finish","arguments":"{}"}}]},"finish_reason":null}]}\n\n' +
          'data: {"id":"chat-order","model":"deployment-a","choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":null}]}\n\n' +
          'data: {"id":"chat-order","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
          'data: [DONE]\n\n',
          'utf-8',
        ),
        'chat-to-responses',
        state,
      ).toString('utf-8');

      expect((output.match(/event: response\.created/g) || [])).toHaveLength(1);
      const textIndex = output.indexOf('"type":"message"');
      const toolIndex = output.indexOf('"type":"function_call"');
      expect(textIndex).toBeGreaterThanOrEqual(0);
      expect(toolIndex).toBeGreaterThan(textIndex);
      expect(output).toContain('"output_index":1');
    });

    it('converts Responses function-call deltas into Chat tool-call chunks', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc-1","call_id":"call-1","name":"finish"}}\n\n' +
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","response_id":"resp-tool","output_index":0,"item_id":"fc-1","delta":"{}"}\n\n' +
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-tool","model":"deployment-b","status":"completed","output":[{"type":"function_call"}]}}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        state,
      ).toString('utf-8');

      expect(output).toContain('"tool_calls"');
      expect(output).toContain('"name":"finish"');
      expect(output).toContain('"finish_reason":"tool_calls"');
      expect(output).toContain('data: [DONE]');
    });

    it('flushes a final SSE event that has no trailing blank line', () => {
      const state: AzureSseTransformState = {
        carry: 'data: {"id":"chat-3","choices":[{"delta":{"content":"tail"},"finish_reason":"stop"}]}'
      };

      const output = flushAzureSseChunk(state, 'chat-to-responses').toString('utf-8');

      expect(output).toContain('"delta":"tail"');
      expect(output).toContain('response.completed');
      expect(state.carry).toBe('');
    });

    it('preserves multi-byte UTF-8 characters split across SSE chunk boundaries', () => {
      const state: AzureSseTransformState = { carry: '' };
      const full = Buffer.from(
        'data: {"id":"chat-utf8","model":"deployment-a","choices":[{"index":0,"delta":{"content":"Привет 🚀"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
        'utf-8',
      );
      const splitAt = full.indexOf(Buffer.from('🚀', 'utf-8')) + 2;
      const part1 = transformAzureSseChunk(full.subarray(0, splitAt), 'chat-to-responses', state).toString('utf-8');
      const part2 = transformAzureSseChunk(full.subarray(splitAt), 'chat-to-responses', state).toString('utf-8');
      const combined = part1 + part2;

      expect(combined).toContain('Привет 🚀');
      expect(combined).not.toContain('\uFFFD');
    });

    it('preserves usage from a trailing usage-only Chat chunk in response.completed', () => {
      const state: AzureSseTransformState = { carry: '' };
      const output = transformAzureSseChunk(
        Buffer.from(
          'data: {"id":"chat-usage","model":"deployment-a","choices":[{"index":0,"delta":{"content":"Ok"},"finish_reason":null}]}\n\n' +
          'data: {"id":"chat-usage","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          'data: {"id":"chat-usage","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n' +
          'data: [DONE]\n\n',
          'utf-8',
        ),
        'chat-to-responses',
        state,
      ).toString('utf-8');

      expect(output).toContain('"input_tokens":12');
      expect(output).toContain('"output_tokens":3');
      expect(output).toContain('"total_tokens":15');
    });

    it('maps response.incomplete, error, and nested response.failed events into Chat SSE', () => {
      const incompleteState: AzureSseTransformState = { carry: '' };
      const incomplete = transformAzureSseChunk(
        Buffer.from(
          'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"resp-inc","model":"dep","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        incompleteState,
      ).toString('utf-8');
      expect(incomplete).toContain('"finish_reason":"length"');
      expect(incomplete).toContain('data: [DONE]');

      const failedState: AzureSseTransformState = { carry: '' };
      const failed = transformAzureSseChunk(
        Buffer.from(
          'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"Quota exceeded","code":"rate_limit"}}}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        failedState,
      ).toString('utf-8');
      expect(failed).toContain('"message":"Quota exceeded"');
      expect(failed).toContain('"code":"rate_limit"');
      expect(failed).toContain('data: [DONE]');

      const errorState: AzureSseTransformState = { carry: '' };
      const errOut = transformAzureSseChunk(
        Buffer.from(
          'event: error\ndata: {"type":"error","error":{"message":"Bad upstream"}}\n\n',
          'utf-8',
        ),
        'responses-to-chat',
        errorState,
      ).toString('utf-8');
      expect(errOut).toContain('"message":"Bad upstream"');
      expect(errOut).toContain('data: [DONE]');
    });

    it('merges adjacent function_call items into one assistant message with multiple tool_calls', () => {
      const converted = convertResponsesRequestToChat({
        model: 'deployment-a',
        input: [
          { type: 'message', role: 'assistant', content: 'Running two tools' },
          { type: 'function_call', call_id: 'call-1', name: 'tool_a', arguments: '{"x":1}' },
          { type: 'function_call', call_id: 'call-2', name: 'tool_b', arguments: '{"y":2}' },
          { type: 'function_call_output', call_id: 'call-1', output: 'a' },
          { type: 'function_call_output', call_id: 'call-2', output: 'b' },
        ],
      });

      const messages = converted.body.messages as Array<Record<string, unknown>>;
      expect(messages).toHaveLength(3);
      expect(messages[0]).toMatchObject({
        role: 'assistant',
        content: 'Running two tools',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } },
          { id: 'call-2', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } },
        ],
      });
    });
  });

  describe('final-wire policy', () => {
    it('reports fields removed by the classic Chat allowlist', () => {
      const result = applyAzureOpenAIWirePolicy({
        messages: [{ role: 'user', content: 'hello' }],
        reasoning_effort: 'high',
        parallel_tool_calls: true,
      }, { wire: 'chat', transport: 'classic' });

      expect(result.value).toEqual({
        messages: [{ role: 'user', content: 'hello' }],
        reasoning_effort: 'high',
      });
      expect(result.removed).toEqual(['parallel_tool_calls']);
      expect(result.policy).toBe('classic-chat');
    });
  });
});
