import { describe, expect, it } from 'vitest';
import { applyAzureOpenAIWirePolicy } from '../azure-openai-sanitizer.js';

describe('Azure OpenAI wire policies', () => {
  it('keeps the classic compatibility profile conservative', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
      parallel_tool_calls: true,
      temperature: 0.2,
    }, { wire: 'chat', transport: 'classic' });

    expect(result.policy).toBe('classic-chat');
    expect(result.value).toEqual({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
      temperature: 0.2,
    });
    expect(result.removed).toEqual(['parallel_tool_calls']);
    expect(result.details).toEqual(['parallel_tool_calls=true']);
  });

  it('reports removed fields with a short safe value only for allow-listed scalars', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      parallel_tool_calls: false,
      prompt_cache_key: 'secret-cache-key',
      metadata: { trace: 'hidden' },
      tool_choice: 'validated',
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    }, { wire: 'chat', transport: 'classic' });
    expect(result.details).toEqual([
      'parallel_tool_calls=false',
      'prompt_cache_key=<string>',
      'metadata=<object>',
      'tool_choice:validated->auto',
    ]);
    expect(JSON.stringify(result.details)).not.toContain('secret-cache-key');
  });

  it('shows the scalar members of a dropped thinking/reasoning config so a lost effort or budget is visible', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      thinking: { type: 'enabled', budget_tokens: 2048 },
      output_config: { effort: 'high' },
      reasoning: { effort: 'high', summary: { nested: true } },
    }, { wire: 'chat', transport: 'classic' });

    expect(result.details).toEqual([
      'thinking={type:enabled,budget_tokens:2048}',
      'output_config={effort:high}',
      'reasoning=<object>',
    ]);
  });

  it('keeps documented v1 Chat capability fields and filters unknown fields', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
      parallel_tool_calls: true,
      prediction: { type: 'content', content: 'hello' },
      unknown_extension: true,
    }, { wire: 'chat', transport: 'v1' });

    expect(result.policy).toBe('v1-chat');
    expect(result.value).toMatchObject({
      reasoning_effort: 'high',
      parallel_tool_calls: true,
      prediction: { type: 'content', content: 'hello' },
    });
    expect(result.removed).toEqual(['unknown_extension']);
  });

  it('maps a non-standard string tool_choice to auto and keeps the standard modes', () => {
    for (const transport of ['classic', 'v1'] as const) {
      const bad = applyAzureOpenAIWirePolicy({
        model: 'deployment-a',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        tool_choice: 'validated',
      }, { wire: 'chat', transport });
      expect((bad.value as { tool_choice: unknown }).tool_choice).toBe('auto');
      expect(bad.modified).toBe(true);
      expect(bad.removed).toEqual(['tool_choice:validated->auto']);

      for (const mode of ['none', 'auto', 'required']) {
        const ok = applyAzureOpenAIWirePolicy({
          model: 'deployment-a',
          messages: [{ role: 'user', content: 'hello' }],
          tool_choice: mode,
        }, { wire: 'chat', transport });
        expect((ok.value as { tool_choice: unknown }).tool_choice).toBe(mode);
        expect(ok.removed).toEqual([]);
      }
    }
  });

  it('keeps Responses nested input items intact while filtering unknown top-level fields', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'deployment-a',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello', provider_extension: true }],
      }],
      reasoning: { effort: 'high', summary: 'auto' },
      unknown_extension: true,
    }, { wire: 'responses', transport: 'v1' });

    expect(result.policy).toBe('v1-responses');
    expect(result.value).toMatchObject({
      input: [{
        content: [{ type: 'input_text', text: 'hello', provider_extension: true }],
      }],
      reasoning: { effort: 'high', summary: 'auto' },
    });
    expect(result.removed).toEqual(['unknown_extension']);
  });

  it('drops reasoning/thinking/cache fields on classic chat but keeps reasoning_effort and plain parameters', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0.5,
      reasoningSummary: 'auto',
      reasoning_summary: 'auto',
      reasoning: { effort: 'high' },
      reasoning_effort: 'high',
      include_reasoning: true,
      reasoning_content: 'hidden',
      thinking: { type: 'enabled' },
      cache_control: { type: 'ephemeral' },
      parallel_tool_calls: true,
      store: true,
      metadata: { trace: 'hidden' },
      prediction: { type: 'content' },
      options: { thinking: { type: 'enabled' }, timeout: 10 },
    }, { wire: 'chat', transport: 'classic' });

    const body = result.value as Record<string, unknown>;
    for (const field of [
      'reasoningSummary', 'reasoning_summary', 'reasoning', 'include_reasoning', 'reasoning_content',
      'thinking', 'cache_control', 'parallel_tool_calls', 'store', 'metadata', 'prediction', 'options',
    ]) {
      expect(body[field]).toBeUndefined();
    }
    expect(body.model).toBe('gpt-5');
    expect(body.temperature).toBe(0.5);
    expect(body.reasoning_effort).toBe('high');
    expect(result.modified).toBe(true);
  });

  it('normalizes message content and nested fields recursively', () => {
    const result = applyAzureOpenAIWirePolicy({
      messages: [{
        role: 'user',
        content: [{
          type: 'text',
          text: 'hello',
          cache_control: { type: 'ephemeral' },
          reasoning_content: 'hidden',
          thinking: { budget_tokens: 1024 },
          nested: { citations: ['hidden'], value: 'kept' },
        }],
        name: 'user-name',
        cache_control: { type: 'ephemeral' },
        reasoning_content: 'hidden',
        thinking: { type: 'enabled' },
        unsupported: 'removed',
      }],
    }, { wire: 'chat', transport: 'classic' });

    expect((result.value as { messages: unknown }).messages).toEqual([{
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
      name: 'user-name',
    }]);
  });

  it('normalizes tool calls and function fields', () => {
    const result = applyAzureOpenAIWirePolicy({
      messages: [{
        role: 'assistant',
        tool_calls: [{
          id: 'call-1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{}', description: 'removed' },
          cache_control: { type: 'ephemeral' },
          extra: 'removed',
        }],
      }],
    }, { wire: 'chat', transport: 'classic' });

    expect((result.value as { messages: Array<{ tool_calls: unknown }> }).messages[0].tool_calls).toEqual([{
      id: 'call-1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{}' },
    }]);
  });

  it('reports a clean body as unmodified', () => {
    const result = applyAzureOpenAIWirePolicy({
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0.7,
    }, { wire: 'chat', transport: 'classic' });

    expect(result.modified).toBe(false);
    expect(result.removed).toEqual([]);
  });

  it('passes a non-object body through untouched', () => {
    for (const value of [null, 'text', 42, [1, 2]]) {
      const result = applyAzureOpenAIWirePolicy(value, { wire: 'chat', transport: 'classic' });
      expect(result.value).toBe(value);
      expect(result.modified).toBe(false);
    }
  });
});
