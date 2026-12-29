import { describe, expect, it } from 'vitest';
import { extractAzureDeploymentDescriptor } from '../azure-deployment-descriptor.js';

describe('extractAzureDeploymentDescriptor', () => {
  it('normalizes known nested capability, limit, pricing, and modality fields', () => {
    const descriptor = extractAzureDeploymentDescriptor({
      features: {
        chat_completion: true,
        responses_api: true,
        tools: true,
        parallel_tool_calls: true,
        reasoning_efforts: ['low', 'medium'],
        apply_patch_tool_type: 'not-confirmed',
      },
      limits: {
        context_window: 400000,
        max_prompt_tokens: '200000',
        max_completion_tokens: 128000,
      },
      pricing: {
        input: '0.000001',
        output: 0.000002,
      },
      input_modalities: ['text', 'image'],
    });

    expect(descriptor).toEqual({
      apiModes: { chat: true, responses: true },
      capabilities: {
        tools: true,
        parallelToolCalls: true,
      },
      limits: {
        contextWindow: 400000,
        maxInputTokens: 200000,
        maxOutputTokens: 128000,
      },
      pricing: { input: 0.000001, output: 0.000002 },
      inputModalities: ['text', 'image'],
      reasoningEfforts: ['low', 'medium'],
    });
  });

  it('returns no descriptor for ordinary Azure deployment identity metadata', () => {
    expect(extractAzureDeploymentDescriptor({
      id: 'deployment-a',
      name: 'deployment-a',
      model: 'gpt-4.1',
    })).toBeUndefined();
  });

  it('derives input modalities from the gateway attachment types when no modality list is published', () => {
    const modalities = (types: string[]) => extractAzureDeploymentDescriptor({
      features: { chat_completion: true },
      input_attachment_types: types,
    })?.inputModalities;

    expect(modalities(['image/*', 'text/plain'])).toEqual(['text', 'image']);
    expect(modalities(['*/*'])).toEqual(['text', 'image']);
    expect(modalities(['text/*', 'application/pdf'])).toEqual(['text']);
    expect(modalities([])).toEqual(['text']);
    expect(extractAzureDeploymentDescriptor({ features: { chat_completion: true } })?.inputModalities).toBeUndefined();
  });

  it('ignores invalid nested values instead of inventing capabilities', () => {
    expect(extractAzureDeploymentDescriptor({
      features: { tools: 'true', parallel_tool_calls: 1 },
      limits: { max_prompt_tokens: 'unknown' },
      pricing: { input: null },
    })).toBeUndefined();
  });
});
