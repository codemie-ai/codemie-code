/**
 * Cost rates in the model list handed to Pi.
 *
 * Pi accepts the `cost` block as optional but every rate inside it as mandatory, and it rejects
 * the whole `models.json` — every CodeMie model, not just the offending entry — when a rate is
 * missing or not a number. Several of these tests exist for that reason alone: one pins the exact
 * key set, the rest pin that no hostile value from the HTTP payload reaches the emitted entry.
 * Whether the serialized file itself loads is proven by the end-to-end harness, not here.
 *
 * The unit conversion is the other half. CodeMie reports USD per token, Pi divides its rates by
 * 1,000,000, so a rate passed through unconverted is not a rounding error — it is a cost report
 * a million times too small, which is indistinguishable from the zero-cost bug this fixes.
 *
 * `lookupPrice` is mocked rather than exercised: the vendored table is refreshed from an upstream
 * source, and tests that assert its current numbers would fail on a data refresh that broke
 * nothing.
 *
 * @group unit
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import type { LlmModel } from '../../../../providers/plugins/sso/sso.http-client.js';

vi.mock('../../../../utils/pricing.js', () => ({
  lookupPrice: vi.fn(),
}));

const fetchMock = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>());
const azureModelsMock = vi.hoisted(() => vi.fn());
vi.mock('@/providers/plugins/azure-openai/azure-deployment-catalog.js', () => ({
  fetchAzureDeploymentModels: azureModelsMock,
  getAzureConnectionConfig: vi.fn(() => ({})),
}));
vi.mock('../../../../providers/plugins/sso/sso.http-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../providers/plugins/sso/sso.http-client.js')>();
  return { ...actual, fetchCodeMieLlmModels: fetchMock };
});
const storeMock = vi.hoisted(() => ({
  retrieveSSOCredentials: vi.fn(),
  retrieveJWTCredentials: vi.fn(async (): Promise<unknown> => null),
}));
// The SSO resolver reads stored logins from CredentialStore: per-URL cookie slot first, JWT slot
// second (both empty here unless a test seeds them).
vi.mock('../../../../utils/security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/security.js')>()),
  CredentialStore: { getInstance: () => storeMock },
}));
vi.mock('../../../../providers/plugins/ollama/ollama.models.js', () => ({
  OllamaModelProxy: class {
    fetchModels(): Promise<never> {
      return Promise.reject(new Error('Ollama unreachable'));
    }
  },
  toCloudOffloadTag: (id: string): string => id,
}));

import { lookupPrice } from '../../../../utils/pricing.js';
import { convertLlmModelToPiEntry, fetchAndBuildPiModels } from '../pi.models.js';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getPiModelsPath } from '../pi.paths.js';

/** What `lookupPrice` returns for a Claude model: already USD per million, with a 1h write rate Pi has no field for. */
const VENDORED_CLAUDE = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheCreation: 3.75,
  cacheWrite1h: 6,
};

function llmModel(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    base_name: 'gpt-4.1',
    deployment_name: 'gpt-4.1',
    label: 'GPT-4.1',
    enabled: true,
    ...overrides,
  };
}

describe('convertLlmModelToPiEntry — cost', () => {
  beforeEach(() => {
    vi.mocked(lookupPrice).mockReset();
    vi.mocked(lookupPrice).mockReturnValue(null);
  });

  describe('API-provided rates', () => {
    it('should convert every rate from USD per token to USD per million', () => {
      const entry = convertLlmModelToPiEntry(
        llmModel({
          cost: {
            input: 0.000002,
            output: 0.000008,
            cache_read_input_token_cost: 0.0000005,
            cache_creation_input_token_cost: 0.0000025,
          },
        }),
      );

      expect(entry.cost?.input).toBeCloseTo(2, 6);
      expect(entry.cost?.output).toBeCloseTo(8, 6);
      expect(entry.cost?.cacheRead).toBeCloseTo(0.5, 6);
      expect(entry.cost?.cacheWrite).toBeCloseTo(2.5, 6);
    });

    it('should win over the vendored table', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(
        llmModel({ cost: { input: 0.000009, output: 0.000009 } }),
      );

      expect(entry.cost?.input).toBeCloseTo(9, 6);
      expect(entry.cost?.output).toBeCloseTo(9, 6);
    });
  });

  describe('per-field fallback', () => {
    it('should take cache rates from the vendored table when the API sends only input and output', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(
        llmModel({ cost: { input: 0.000002, output: 0.000008 } }),
      );

      expect(entry.cost?.input).toBeCloseTo(2, 6);
      expect(entry.cost?.output).toBeCloseTo(8, 6);
      expect(entry.cost?.cacheRead).toBe(0.3);
      expect(entry.cost?.cacheWrite).toBe(3.75);
    });

    it('should price a model entirely from the vendored table when the API sends no cost at all', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(llmModel({ deployment_name: 'claude-sonnet-5' }));

      expect(lookupPrice).toHaveBeenCalledWith('claude-sonnet-5');
      expect(entry.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    });
  });

  describe('shape Pi accepts', () => {
    it('should emit exactly the four rates Pi defines, dropping the 1h cache-write rate', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(llmModel({ deployment_name: 'claude-sonnet-5' }));

      expect(Object.keys(entry.cost ?? {}).sort()).toEqual(['cacheRead', 'cacheWrite', 'input', 'output']);
    });

    it('should omit cost entirely when no source prices the model', () => {
      const entry = convertLlmModelToPiEntry(llmModel({ deployment_name: 'some-unpriced-model' }));

      expect(entry.cost).toBeUndefined();
      expect('cost' in entry).toBe(false);
    });

    it('should omit cost when the API reports every rate as zero and the table has no entry', () => {
      const entry = convertLlmModelToPiEntry(
        llmModel({ cost: { input: 0, output: 0, cache_read_input_token_cost: 0 } }),
      );

      expect(entry.cost).toBeUndefined();
    });
  });

  describe('malformed API payloads', () => {
    it('should fall back to the vendored table instead of emitting a non-number', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(
        llmModel({
          cost: {
            input: Number.NaN,
            output: Number.POSITIVE_INFINITY,
            cache_read_input_token_cost: -0.000001,
            cache_creation_input_token_cost: '0.000004' as unknown as number,
          },
        }),
      );

      expect(entry.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
      for (const rate of Object.values(entry.cost ?? {})) {
        expect(Number.isFinite(rate)).toBe(true);
      }
    });

    it('should fall back to zero when neither the payload nor the table yields a rate', () => {
      const entry = convertLlmModelToPiEntry(
        llmModel({ cost: { input: 0.000002, output: Number.NaN } }),
      );

      expect(entry.cost?.input).toBeCloseTo(2, 6);
      expect(entry.cost?.output).toBe(0);
    });

    /**
     * A rate large enough to overflow only once scaled: `1e308` is finite in the payload, so
     * screening the input accepts it, and `Infinity` serializes as `null` — which costs Pi the
     * entire file. The product has to be screened too.
     */
    it('should fall back when a finite rate overflows on conversion to per-million', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(llmModel({ cost: { input: 1e308, output: 0.000008 } }));

      expect(entry.cost?.input).toBe(3);
      expect(entry.cost?.output).toBeCloseTo(8, 6);
      expect(JSON.parse(JSON.stringify(entry)).cost.input).toBe(3);
    });

    it('should fall back to zero when an overflowing rate has no table entry either', () => {
      const entry = convertLlmModelToPiEntry(
        llmModel({ cost: { input: Number.MAX_VALUE, output: 0.000008 } }),
      );

      expect(entry.cost?.input).toBe(0);
      for (const rate of Object.values(entry.cost ?? {})) {
        expect(Number.isFinite(rate)).toBe(true);
      }
    });
  });

  describe('price table failures', () => {
    /**
     * The table is a vendored JSON asset read on first lookup, and this conversion runs inside the
     * plugin's unguarded `beforeRun`. A read failure must cost the user their cost report, never
     * their session.
     */
    it('should still produce an entry when the price table cannot be read', () => {
      vi.mocked(lookupPrice).mockImplementation(() => {
        throw new Error("ENOENT: no such file or directory, open 'pricing.json'");
      });

      const entry = convertLlmModelToPiEntry(
        llmModel({ deployment_name: 'claude-sonnet-5', cost: { input: 0.000003 } }),
      );

      expect(entry.id).toBe('claude-sonnet-5');
      expect(entry.cost?.input).toBeCloseTo(3, 6);
      expect(entry.cost?.output).toBe(0);
    });

    it('should omit cost rather than throw when the table fails and the API priced nothing', () => {
      vi.mocked(lookupPrice).mockImplementation(() => {
        throw new Error('Unexpected token in JSON');
      });

      const entry = convertLlmModelToPiEntry(llmModel({ deployment_name: 'claude-sonnet-5' }));

      expect(entry.cost).toBeUndefined();
      expect(entry.id).toBe('claude-sonnet-5');
    });
  });

  describe('zero as an authoritative price', () => {
    /**
     * `0` from the API is a stated price, so it suppresses the table for that field while the
     * other fields still fall back — the per-field `??` semantics, pinned because the consequence
     * is easy to break by "fixing" zero into a gap.
     */
    it('should let an explicit zero suppress the table for that field only', () => {
      vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

      const entry = convertLlmModelToPiEntry(
        llmModel({ deployment_name: 'claude-sonnet-5', cost: { input: 0, output: 0 } }),
      );

      expect(entry.cost).toEqual({ input: 0, output: 0, cacheRead: 0.3, cacheWrite: 3.75 });
    });
  });

  it('should leave every other field of the entry untouched', () => {
    vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

    const entry = convertLlmModelToPiEntry(
      llmModel({ deployment_name: 'claude-sonnet-5', label: 'Claude Sonnet 5', multimodal: true }),
    );

    expect(entry.id).toBe('claude-sonnet-5');
    expect(entry.name).toBe('Claude Sonnet 5');
    expect(entry.input).toEqual(['text', 'image']);
    expect(entry.reasoning).toBe(true);
    expect(entry.compat).toEqual({ forceAdaptiveThinking: true });
  });

  it('should enable forceAdaptiveThinking for claude-haiku-5-5', () => {
    vi.mocked(lookupPrice).mockReturnValue(VENDORED_CLAUDE);

    const entry = convertLlmModelToPiEntry(
      llmModel({ deployment_name: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }),
    );

    expect(entry.id).toBe('claude-haiku-5-5');
    expect(entry.compat).toEqual({ forceAdaptiveThinking: true });
  });
});

describe('convertLlmModelToPiEntry — GPT-6 limits and routing', () => {
  beforeEach(() => {
    vi.mocked(lookupPrice).mockReset();
    vi.mocked(lookupPrice).mockReturnValue(null);
  });

  function gpt6Model(id: string): LlmModel {
    return llmModel({ base_name: id, deployment_name: id, label: id });
  }

  it('should report a 1050000-token window for gpt-6-luna', () => {
    const entry = convertLlmModelToPiEntry(gpt6Model('gpt-6-luna'));

    expect(entry.contextWindow).toBe(1050000);
    expect(entry.maxTokens).toBe(128000);
  });

  it('should report a 1050000-token window for a vendor-prefixed id', () => {
    const entry = convertLlmModelToPiEntry(gpt6Model('openai.gpt-6-sol'));

    expect(entry.contextWindow).toBe(1050000);
    expect(entry.maxTokens).toBe(128000);
  });

  it('should route gpt-6-luna via openai-responses with reasoning', () => {
    const entry = convertLlmModelToPiEntry(gpt6Model('gpt-6-luna'));

    expect(entry.api).toBe('openai-responses');
    expect(entry.reasoning).toBe(true);
  });
});

describe('fetchAndBuildPiModels SSO lookup (profile baseUrl first)', () => {
  const creds = { cookies: { s: '1' }, apiUrl: 'https://api.sso.example/code-assistant-api' };
  const profile = JSON.stringify({ provider: 'ai-run-sso', baseUrl: 'https://profile.example.com' });
  let cwd: string;

  beforeEach(() => {
    fetchMock.mockReset();
    storeMock.retrieveSSOCredentials.mockReset();
    storeMock.retrieveJWTCredentials.mockReset();
    storeMock.retrieveJWTCredentials.mockResolvedValue(null);
    vi.mocked(lookupPrice).mockReturnValue(undefined as never);
    cwd = mkdtempSync(join(tmpdir(), 'pi-models-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('fetches the catalog for a baseUrl-only profile with CODEMIE_URL unset', async () => {
    storeMock.retrieveSSOCredentials.mockResolvedValue(creds);
    fetchMock.mockResolvedValue([llmModel()]);

    await fetchAndBuildPiModels({ CODEMIE_PROFILE_CONFIG: profile }, cwd);

    expect(storeMock.retrieveSSOCredentials).toHaveBeenCalledWith('https://profile.example.com');
    expect(fetchMock).toHaveBeenCalledWith(creds.apiUrl, creds.cookies, undefined);
  });

  it('ignores the proxy-rewritten CODEMIE_BASE_URL', async () => {
    storeMock.retrieveSSOCredentials.mockResolvedValue(creds);
    fetchMock.mockResolvedValue([llmModel()]);

    await fetchAndBuildPiModels(
      { CODEMIE_PROFILE_CONFIG: profile, CODEMIE_BASE_URL: 'http://localhost:4321' },
      cwd,
    );

    expect(storeMock.retrieveSSOCredentials).toHaveBeenCalledWith('https://profile.example.com');
  });
});

/**
 * Pi validates provider-level `compat` against a strict schema and drops the whole `models.json`
 * when it meets an unknown `thinkingFormat` literal, which surfaces as `Unknown provider "..."`.
 * Every code path that writes the file must therefore omit the field.
 */
describe('fetchAndBuildPiModels — provider compat accepted by Pi', () => {
  let cwd: string;

  beforeEach(async () => {
    vi.mocked(lookupPrice).mockReset();
    vi.mocked(lookupPrice).mockReturnValue(null);
    cwd = await mkdtemp(join(tmpdir(), 'pi-models-compat-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function buildAndRead(env: NodeJS.ProcessEnv): Promise<Record<string, { compat?: Record<string, unknown> }>> {
    await fetchAndBuildPiModels(env, cwd);
    const parsed = JSON.parse(await readFile(getPiModelsPath(cwd), 'utf-8')) as {
      providers: Record<string, { compat?: Record<string, unknown> }>;
    };
    return parsed.providers;
  }

  function expectAcceptedCompat(providers: Record<string, { compat?: Record<string, unknown> }>): void {
    for (const provider of Object.values(providers)) {
      expect(provider.compat).not.toHaveProperty('thinkingFormat');
      expect(provider.compat?.supportsReasoningEffort).toBe(true);
    }
  }

  it('should omit thinkingFormat for codemie-anthropic on the static fallback path', async () => {
    const providers = await buildAndRead({
      CODEMIE_BASE_URL: 'http://127.0.0.1:4000',
      CODEMIE_MODEL: 'claude-sonnet-4-6',
    });

    expect(providers).toHaveProperty('codemie-anthropic');
    expectAcceptedCompat(providers);
  });

  it('should omit thinkingFormat for codemie-proxy on the static fallback path', async () => {
    const providers = await buildAndRead({
      CODEMIE_BASE_URL: 'http://127.0.0.1:4000',
      CODEMIE_MODEL: 'gpt-5.4',
    });

    expect(providers).toHaveProperty('codemie-proxy');
    expectAcceptedCompat(providers);
  });

  it('should omit thinkingFormat for the ollama provider', async () => {
    const providers = await buildAndRead({
      CODEMIE_PROVIDER: 'ollama',
      CODEMIE_MODEL: 'qwen3',
    });

    expect(providers).toHaveProperty('ollama');
    expectAcceptedCompat(providers);
  });

  it('omits the obsolete thinkingFormat from the Azure provider catalog', async () => {
    azureModelsMock.mockResolvedValue([{ id: 'deployment-a', name: 'Deployment A' }]);
    await fetchAndBuildPiModels({
      CODEMIE_PROVIDER: 'azure-openai',
      CODEMIE_MODEL: 'deployment-a',
      CODEMIE_BASE_URL: 'http://127.0.0.1:4321',
    }, cwd);
    const config = JSON.parse(readFileSync(join(cwd, '.pi', 'codemie', 'agent', 'models.json'), 'utf-8'));

    expect(config.providers['codemie-proxy'].compat).toEqual({ supportsReasoningEffort: true });
    expect(config.providers['codemie-proxy'].models[0].id).toBe('deployment-a');
  });

  it('takes the Azure output limit from the gateway descriptor or a case-insensitive family, never 4096', async () => {
    azureModelsMock.mockResolvedValue([
      { id: 'Foundry.FW-GLM-5.3-Flash', name: 'GLM', metadata: { descriptor: { limits: { maxOutputTokens: 131072 } } } },
      { id: 'DeepSeek-V4.1-Flash-2026-09-10', name: 'DeepSeek' },
      { id: 'some-unknown-model', name: 'Unknown' },
      { id: 'gpt-5.6-luna-2026-07-09', name: 'Luna' },
    ]);
    await fetchAndBuildPiModels({
      CODEMIE_PROVIDER: 'azure-openai',
      CODEMIE_MODEL: 'some-unknown-model',
      CODEMIE_BASE_URL: 'http://127.0.0.1:4321',
    }, cwd);
    const config = JSON.parse(readFileSync(join(cwd, '.pi', 'codemie', 'agent', 'models.json'), 'utf-8'));
    const limits = Object.fromEntries(
      config.providers['codemie-proxy'].models.map((m: { id: string; maxTokens: number }) => [m.id, m.maxTokens]),
    );

    expect(limits['Foundry.FW-GLM-5.3-Flash']).toBe(131072);
    expect(limits['DeepSeek-V4.1-Flash-2026-09-10']).toBe(65536);
    expect(limits['some-unknown-model']).toBe(32768);
    expect(limits['gpt-5.6-luna-2026-07-09']).toBe(128000);
  });

  it('takes image input for Azure deployments from the gateway-published attachment types', async () => {
    azureModelsMock.mockResolvedValue([
      { id: 'vision-model', name: 'Vision', metadata: { descriptor: { inputModalities: ['text', 'image'] } } },
      { id: 'text-model', name: 'Text', metadata: { descriptor: { inputModalities: ['text'] } } },
      { id: 'unknown-model', name: 'Unknown' },
    ]);
    await fetchAndBuildPiModels({
      CODEMIE_PROVIDER: 'azure-openai',
      CODEMIE_MODEL: 'unknown-model',
      CODEMIE_BASE_URL: 'http://127.0.0.1:4321',
    }, cwd);
    const config = JSON.parse(readFileSync(join(cwd, '.pi', 'codemie', 'agent', 'models.json'), 'utf-8'));
    const input = Object.fromEntries(
      config.providers['codemie-proxy'].models.map((m: { id: string; input: string[] }) => [m.id, m.input]),
    );

    expect(input['vision-model']).toEqual(['text', 'image']);
    expect(input['text-model']).toEqual(['text']);
    expect(input['unknown-model']).toEqual(['text']);
  });
});
