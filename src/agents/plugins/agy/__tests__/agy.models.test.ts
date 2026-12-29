/**
 * Antigravity CLI gateway model list (catalog fetch mocked: no network).
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmModel } from '../../../../providers/plugins/sso/sso.http-client.js';

const fetchCatalogMock = vi.hoisted(() => vi.fn<() => Promise<LlmModel[] | undefined>>());
vi.mock('../../../../providers/plugins/sso/sso.catalog.js', () => ({
  fetchCodeMieCatalogForEnv: fetchCatalogMock,
}));

const azureDeploymentsMock = vi.hoisted(() => vi.fn<() => Promise<Array<{ id: string; name: string }>>>());
vi.mock('@/providers/plugins/azure-openai/azure-deployment-catalog.js', () => ({
  fetchAzureDeploymentModels: azureDeploymentsMock,
  getAzureConnectionConfig: () => ({ endpoint: 'https://gateway.example' }),
}));

const { getAgyModelIds, resolveAgyGatewayModels } = await import('../agy.models.js');

/** Minimal LlmModel factory (only the fields the reader touches). */
function model(fields: Partial<LlmModel>): LlmModel {
  return { enabled: true, ...fields } as LlmModel;
}

describe('getAgyModelIds', () => {
  it('keeps every provider, in catalog order', () => {
    const ids = getAgyModelIds([
      model({ deployment_name: 'claude-sonnet-4-6' }),
      model({ deployment_name: 'gpt-5' }),
      model({ deployment_name: 'gemini-3.1-pro' }),
    ]);

    expect(ids).toEqual(['claude-sonnet-4-6', 'gpt-5', 'gemini-3.1-pro']);
  });

  it('skips disabled models', () => {
    const ids = getAgyModelIds([
      model({ deployment_name: 'gpt-5', enabled: false }),
      model({ deployment_name: 'gemini-3.1-pro' }),
    ]);

    expect(ids).toEqual(['gemini-3.1-pro']);
  });

  it('prefers deployment_name, then base_name, then label', () => {
    const ids = getAgyModelIds([
      model({ deployment_name: 'dep', base_name: 'base', label: 'lbl' }),
      model({ base_name: 'base-only', label: 'lbl' }),
      model({ label: 'label-only' }),
    ]);

    expect(ids).toEqual(['dep', 'base-only', 'label-only']);
  });

  it('prefers an id without whitespace over a display label', () => {
    const ids = getAgyModelIds([model({ deployment_name: 'Gemini 3.1 Pro', base_name: 'gemini-3.1-pro' })]);

    expect(ids).toEqual(['gemini-3.1-pro']);
  });

  it('drops models without any name', () => {
    expect(getAgyModelIds([model({})])).toEqual([]);
  });
});

describe('resolveAgyGatewayModels', () => {
  beforeEach(() => {
    fetchCatalogMock.mockReset();
  });

  it('puts CODEMIE_MODEL first, then the other catalog models without duplicates', async () => {
    fetchCatalogMock.mockResolvedValue([
      model({ deployment_name: 'gpt-5' }),
      model({ deployment_name: 'claude-sonnet-4-6' }),
      model({ deployment_name: 'gpt-5' }),
    ]);

    const models = await resolveAgyGatewayModels({ CODEMIE_MODEL: 'claude-sonnet-4-6' });

    expect(models).toEqual(['claude-sonnet-4-6', 'gpt-5']);
  });

  it('lists a Gemini 4 profile model first as its medium variant', async () => {
    fetchCatalogMock.mockResolvedValue([model({ deployment_name: 'gpt-5' }), model({ deployment_name: 'gemini-4-carbon' })]);

    const models = await resolveAgyGatewayModels({ CODEMIE_MODEL: 'gemini-4-carbon' });

    expect(models).toEqual(['gemini-4-carbon-medium', 'gemini-4-carbon-low', 'gemini-4-carbon-high', 'gpt-5']);
  });

  it('reads the catalog without requiring stored credentials', async () => {
    fetchCatalogMock.mockResolvedValue([]);
    const env = { CODEMIE_MODEL: 'gpt-5' };

    await resolveAgyGatewayModels(env);

    expect(fetchCatalogMock).toHaveBeenCalledWith(env, { logPrefix: '[agy-models]', requireCredentials: false });
  });

  it('falls back to the profile model when the catalog fetch throws', async () => {
    fetchCatalogMock.mockRejectedValue(new Error('network down'));

    await expect(resolveAgyGatewayModels({ CODEMIE_MODEL: 'gpt-5' })).resolves.toEqual(['gpt-5']);
  });

  it('falls back to the profile model when the environment has no CodeMie auth', async () => {
    fetchCatalogMock.mockResolvedValue(undefined);

    await expect(resolveAgyGatewayModels({ CODEMIE_MODEL: 'gpt-5' })).resolves.toEqual(['gpt-5']);
  });

  it('returns the catalog models when no profile model is set', async () => {
    fetchCatalogMock.mockResolvedValue([model({ deployment_name: 'gpt-5' })]);

    await expect(resolveAgyGatewayModels({})).resolves.toEqual(['gpt-5']);
  });

  it('returns an empty list when there is neither a profile model nor a catalog', async () => {
    fetchCatalogMock.mockResolvedValue(undefined);

    await expect(resolveAgyGatewayModels({})).resolves.toEqual([]);
  });

  it('lists the gateway deployments for an azure-openai profile and skips the CodeMie catalog', async () => {
    azureDeploymentsMock.mockResolvedValue([
      { id: 'gemini-3.7-flash', name: 'gemini-3.7-flash' },
      { id: 'gpt-5.6-luna-2026-07-09', name: 'gpt-5.6-luna-2026-07-09' },
    ]);

    const models = await resolveAgyGatewayModels({ CODEMIE_PROVIDER: 'azure-openai', CODEMIE_MODEL: 'gpt-5.6-luna-2026-07-09' });

    expect(models).toEqual(['gpt-5.6-luna-2026-07-09', 'gemini-3.7-flash']);
    expect(fetchCatalogMock).not.toHaveBeenCalled();
  });
});
