import { describe, expect, it } from 'vitest';
import {
  buildAzureTargetUrl,
  getAzureRouteCandidates,
  type AzureRouteCandidate,
} from '../azure-openai-routing.js';

describe('Azure OpenAI automatic route negotiation', () => {
  it('covers every valid harness-wire, Azure-wire, and transport combination', () => {
    const expected: AzureRouteCandidate[] = [
      { harnessWire: 'chat', azureWire: 'chat', transport: 'classic', bridged: false },
      { harnessWire: 'chat', azureWire: 'chat', transport: 'v1', bridged: false },
      { harnessWire: 'chat', azureWire: 'responses', transport: 'v1', bridged: true },
      { harnessWire: 'responses', azureWire: 'responses', transport: 'v1', bridged: false },
      { harnessWire: 'responses', azureWire: 'chat', transport: 'v1', bridged: true },
      { harnessWire: 'responses', azureWire: 'chat', transport: 'classic', bridged: true },
    ];

    const actual = [
      ...getAzureRouteCandidates('chat'),
      ...getAzureRouteCandidates('responses'),
    ];

    expect(actual).toEqual(expected);
  });

  it('keeps the existing classic Chat route first for Chat harnesses', () => {
    expect(getAzureRouteCandidates('chat')[0]).toEqual({
      harnessWire: 'chat',
      azureWire: 'chat',
      transport: 'classic',
      bridged: false,
    });
  });

  it('checks native Responses before bridge fallbacks for Responses harnesses', () => {
    expect(getAzureRouteCandidates('responses')).toEqual([
      { harnessWire: 'responses', azureWire: 'responses', transport: 'v1', bridged: false },
      { harnessWire: 'responses', azureWire: 'chat', transport: 'v1', bridged: true },
      { harnessWire: 'responses', azureWire: 'chat', transport: 'classic', bridged: true },
    ]);
  });

  it('filters candidates by an explicitly configured Azure transport', () => {
    expect(getAzureRouteCandidates('chat', 'classic')).toEqual([
      { harnessWire: 'chat', azureWire: 'chat', transport: 'classic', bridged: false },
    ]);
    expect(getAzureRouteCandidates('responses', 'classic')).toEqual([
      { harnessWire: 'responses', azureWire: 'chat', transport: 'classic', bridged: true },
    ]);
    expect(getAzureRouteCandidates('chat', 'v1')).toEqual([
      { harnessWire: 'chat', azureWire: 'chat', transport: 'v1', bridged: false },
      { harnessWire: 'chat', azureWire: 'responses', transport: 'v1', bridged: true },
    ]);
  });

  it('builds the expected upstream operation for every matrix row', () => {
    const config = {
      endpoint: 'https://resource.example.test/prefix',
      apiVersion: '2025-04-01-preview',
    };
    const requestUrl = new URL('http://proxy.test/v1/responses?stream=true&api-version=old');
    const expected = [
      'https://resource.example.test/prefix/openai/deployments/deployment-a/chat/completions?stream=true&api-version=2025-04-01-preview',
      'https://resource.example.test/prefix/openai/v1/chat/completions?stream=true',
      'https://resource.example.test/prefix/openai/v1/responses?stream=true',
    ];

    const candidates = getAzureRouteCandidates('responses');
    expect(candidates.map(candidate => buildAzureTargetUrl(
      config,
      candidate,
      requestUrl,
      'deployment-a',
      'responses',
    ))).toEqual([
      'https://resource.example.test/prefix/openai/v1/responses?stream=true',
      'https://resource.example.test/prefix/openai/v1/chat/completions?stream=true',
      'https://resource.example.test/prefix/openai/deployments/deployment-a/chat/completions?stream=true&api-version=2025-04-01-preview',
    ]);

    const chatCandidates = getAzureRouteCandidates('chat');
    expect(chatCandidates.map(candidate => buildAzureTargetUrl(
      config,
      candidate,
      new URL('http://proxy.test/v1/chat/completions?stream=true'),
      'deployment-a',
      'chat/completions',
    ))).toEqual([
      expected[0],
      expected[1],
      expected[2],
    ]);
  });

  it('preserves the legacy completions operation for direct Chat routes', () => {
    const candidate = getAzureRouteCandidates('chat')[0];
    const target = buildAzureTargetUrl(
      {
        endpoint: 'https://resource.example.test',
        apiVersion: '2025-04-01-preview',
      },
      candidate,
      new URL('http://proxy.test/v1/completions'),
      'deployment-a',
      'completions',
    );

    expect(target).toBe(
      'https://resource.example.test/openai/deployments/deployment-a/completions?api-version=2025-04-01-preview',
    );
  });
});
