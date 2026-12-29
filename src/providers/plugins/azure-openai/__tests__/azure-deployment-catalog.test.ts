import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertExplicitAzureDeploymentAllowed,
  getAzureConnectionConfig,
} from '../azure-deployment-catalog.js';
import { resolveAzureCodexModel } from '@/agents/plugins/codex/codex-models.js';
import { CodexPluginMetadata } from '@/agents/plugins/codex/codex.plugin.js';
import { buildModelPickerOptions, resolveClaudeModel } from '@/agents/plugins/claude/claude.models.js';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { AzureOpenAITemplate } from '../azure-openai.template.js';
import '../index.js';

describe('azure-deployment-catalog', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'codemie-azure-catalog-test-'));
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    delete process.env.CODEMIE_CODEX_MODEL_CATALOG_JSON;
    rmSync(tempHome, { recursive: true, force: true });
  });

  describe('assertExplicitAzureDeploymentAllowed', () => {
    it('allows listed deployments, rejects unlisted ones, and allows any name when listing is empty', () => {
      expect(() => assertExplicitAzureDeploymentAllowed('prod-gpt', ['prod-gpt'], 'codemie-codex')).not.toThrow();
      expect(() => assertExplicitAzureDeploymentAllowed('missing-gpt', ['prod-gpt'], 'codemie-codex'))
        .toThrow(/not available for codemie-codex/);
      expect(() => assertExplicitAzureDeploymentAllowed('custom-dep', [], 'codemie-codex')).not.toThrow();
    });
  });

  describe('getAzureConnectionConfig', () => {
    it('resolves bearer token from tokenEnvVar over stored token', () => {
      const config = getAzureConnectionConfig({
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_AZURE_OPENAI_BASE_URL: 'https://resource.example.test',
        CODEMIE_PROFILE_CONFIG: JSON.stringify({
          authMethod: 'jwt',
          jwtConfig: { tokenEnvVar: 'MY_AZURE_TOKEN', token: 'stored-token' },
        }),
        MY_AZURE_TOKEN: 'env-token',
      });

      expect(config).toMatchObject({
        endpoint: 'https://resource.example.test',
        authMethod: 'bearer',
        bearerToken: 'env-token',
      });
    });
  });

  describe('resolveAzureCodexModel', () => {
    it('accepts an explicitly configured custom deployment name and writes a Codex model catalog', async () => {
      const modelProxy = ProviderRegistry.getModelProxy('azure-openai')!;
      vi.spyOn(modelProxy, 'fetchModels').mockResolvedValueOnce([
        { id: 'my-prod-gpt', name: 'my-prod-gpt' },
        { id: 'gpt-5.4-2026-03-05', name: 'gpt-5.4-2026-03-05' },
        { id: 'gpt-5.3-codex-2026-02-24', name: 'gpt-5.3-codex-2026-02-24' },
        { id: 'anthropic.claude-sonnet-4-6', name: 'anthropic.claude-sonnet-4-6' },
      ]);

      const resolution = await resolveAzureCodexModel({
        CODEMIE_PROVIDER: 'azure-openai',
        CODEMIE_MODEL: 'my-prod-gpt',
        CODEMIE_AZURE_OPENAI_BASE_URL: 'https://resource.example.test',
        CODEMIE_API_KEY: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      });

      expect(resolution.selectedModel).toBe('my-prod-gpt');
      expect(resolution.availableModels).toEqual([
        'my-prod-gpt',
        'gpt-5.4-2026-03-05',
        'gpt-5.3-codex-2026-02-24',
      ]);
      expect(resolution.catalogPath).toBeTruthy();
      expect(existsSync(resolution.catalogPath!)).toBe(true);

      const catalog = JSON.parse(readFileSync(resolution.catalogPath!, 'utf-8')) as {
        models: Array<{ slug: string; priority: number }>;
      };
      expect(catalog.models.map(m => m.slug)).toEqual([
        'my-prod-gpt',
        'gpt-5.4-2026-03-05',
        'gpt-5.3-codex-2026-02-24',
      ]);
      expect(catalog.models[0].priority).toBe(0);
    });

    it('still rejects known incompatible families like Claude for Codex', async () => {
      const modelProxy = ProviderRegistry.getModelProxy('azure-openai')!;
      vi.spyOn(modelProxy, 'fetchModels').mockResolvedValueOnce([
        { id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6' },
      ]);

      await expect(resolveAzureCodexModel({
        CODEMIE_PROVIDER: 'azure-openai',
        CODEMIE_MODEL: 'claude-sonnet-4-6',
        CODEMIE_AZURE_OPENAI_BASE_URL: 'https://resource.example.test',
        CODEMIE_API_KEY: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      })).rejects.toThrow(/No Azure GPT\/Codex deployment is available/);
    });

    it('escapes Windows backslashes in model_catalog_json TOML config argument', () => {
      process.env.CODEMIE_CODEX_MODEL_CATALOG_JSON = 'C:\\Users\\dev\\.codex\\codemie\\models.json';
      const args = CodexPluginMetadata.lifecycle!.enrichArgs!(
        [],
        {
          provider: 'azure-openai',
          baseUrl: 'http://127.0.0.1:4567',
          apiKey: 'proxy-handled',
          model: 'gpt-5.4',
        },
      );
      expect(args).toContain('model_catalog_json="C:\\\\Users\\\\dev\\\\.codex\\\\codemie\\\\models.json"');
    });
  });

  describe('Claude model picker and tier resolution for azure-openai', () => {
    it('populates Claude /model picker options from Azure deployments without [1m] suffixes and resolves tiers', async () => {
      const modelProxy = ProviderRegistry.getModelProxy('azure-openai')!;
      vi.spyOn(modelProxy, 'fetchModels').mockResolvedValueOnce([
        { id: 'gpt-5.4-2026-03-05', name: 'gpt-5.4-2026-03-05' },
        { id: 'anthropic.claude-haiku-4-5-20251001-v1:0', name: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
        { id: 'anthropic.claude-sonnet-4-6', name: 'anthropic.claude-sonnet-4-6' },
        { id: 'anthropic.claude-opus-4-6-v1', name: 'anthropic.claude-opus-4-6-v1' },
      ]);

      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'azure-openai',
        CODEMIE_MODEL: 'anthropic.claude-sonnet-4-6',
        CODEMIE_AZURE_OPENAI_BASE_URL: 'https://claude-picker.example.test',
        CODEMIE_API_KEY: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      };

      const options = await buildModelPickerOptions(env);
      expect(options.map(o => o.model)).toEqual([
        'anthropic.claude-sonnet-4-6',
        'anthropic.claude-opus-4-6-v1',
        'anthropic.claude-haiku-4-5-20251001-v1:0',
      ]);
      expect(options.every(o => !o.model.includes('[1m]'))).toBe(true);

      const haiku = await resolveClaudeModel(env, 'haiku');
      expect(haiku?.selectedModel).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
      const opus = await resolveClaudeModel(env, 'opus');
      expect(opus?.selectedModel).toBe('anthropic.claude-opus-4-6-v1');
    });

    it('wires defaultAgentHooks on AzureOpenAITemplate so Claude receives --settings and --model', () => {
      const prevSettings = process.env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS;
      const prevModel = process.env.CODEMIE_MODEL;
      const prevExt = process.env.CODEMIE_CLAUDE_EXTENSION_DIR;
      try {
        delete process.env.CODEMIE_CLAUDE_EXTENSION_DIR;
        process.env.CODEMIE_MODEL = 'anthropic.claude-sonnet-4-6';
        process.env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS = '/tmp/claude-picker.json';
        const args = AzureOpenAITemplate.agentHooks?.claude?.enrichArgs?.(['-p', 'hi'], {} as never);
        expect(args).toEqual([
          '--settings',
          '/tmp/claude-picker.json',
          '--model',
          'anthropic.claude-sonnet-4-6',
          '-p',
          'hi',
        ]);
      } finally {
        if (prevSettings === undefined) delete process.env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS;
        else process.env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS = prevSettings;
        if (prevModel === undefined) delete process.env.CODEMIE_MODEL;
        else process.env.CODEMIE_MODEL = prevModel;
        if (prevExt === undefined) delete process.env.CODEMIE_CLAUDE_EXTENSION_DIR;
        else process.env.CODEMIE_CLAUDE_EXTENSION_DIR = prevExt;
      }
    });
  });
});
