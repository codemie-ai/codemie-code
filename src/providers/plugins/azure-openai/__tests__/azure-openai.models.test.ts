import { afterEach, describe, expect, it, vi } from 'vitest';
import { AzureOpenAIModelProxy } from '../azure-openai.models.js';
import { ConfigurationError } from '@/utils/errors.js';

const config = {
  baseUrl: 'https://resource.example.test/code-assistant-api',
  apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
} as never;

describe('AzureOpenAIModelProxy.fetchDeploymentInfos', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes an abort signal so a stuck endpoint cannot hang setup', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'dep-a' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new AzureOpenAIModelProxy('', undefined).fetchDeploymentInfos(config);

    expect(result.map((d) => d.id)).toEqual(['dep-a']);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('turns a network failure or timeout into a readable ConfigurationError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('The operation was aborted due to timeout');
    }));

    const call = new AzureOpenAIModelProxy('', undefined).fetchDeploymentInfos(config);

    await expect(call).rejects.toBeInstanceOf(ConfigurationError);
    await expect(call).rejects.toThrow(/Failed to reach Azure OpenAI deployments endpoint: .*timeout/);
  });

  it('falls back from /openai/deployments to /openai/v1/models on 404', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('/openai/deployments')) {
        return new Response('{"error":{"code":"404","message":"Resource not found"}}', { status: 404 });
      }
      return new Response(JSON.stringify({ data: [{ id: 'my-prod-gpt', object: 'model' }] }), { status: 200 });
    }));

    const result = await new AzureOpenAIModelProxy('', undefined).fetchDeploymentInfos(config);

    expect(urls).toEqual([
      'https://resource.example.test/code-assistant-api/openai/deployments?api-version=2025-04-01-preview',
      'https://resource.example.test/code-assistant-api/openai/v1/models',
    ]);
    expect(result.map(d => d.id)).toEqual(['my-prod-gpt']);
  });

  it('falls back to /openai/models and returns [] when all listing endpoints return 404', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return new Response('Not Found', { status: 404 });
    }));

    const result = await new AzureOpenAIModelProxy('', undefined).fetchDeploymentInfos(config);

    expect(urls).toEqual([
      'https://resource.example.test/code-assistant-api/openai/deployments?api-version=2025-04-01-preview',
      'https://resource.example.test/code-assistant-api/openai/v1/models',
      'https://resource.example.test/code-assistant-api/openai/models?api-version=2025-04-01-preview',
    ]);
    expect(result).toEqual([]);
  });

  it('does not swallow 401/403 authentication errors into fallback requests', async () => {
    const fetchMock = vi.fn(async () => new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new AzureOpenAIModelProxy('', undefined).fetchDeploymentInfos(config))
      .rejects.toThrow(/401 Unauthorized/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
