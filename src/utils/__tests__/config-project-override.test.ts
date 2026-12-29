/**
 * Project-Level Configuration Tests
 *
 * Tests for project-level configuration overrides and priority system
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ConfigLoader } from '../config.js';
import type { MultiProviderConfig, CodeMieIntegrationInfo } from '../../env/types.js';
import * as paths from '../paths.js';
import { PassThrough } from 'node:stream';
import { logger } from '../logger.js';
import { resetModelOriginRecords } from '../model-origin.js';

// Test utilities
const TEST_DIR = path.join(process.cwd(), 'tmp-test-config');
const GLOBAL_CONFIG_DIR = path.join(TEST_DIR, '.codemie');
const GLOBAL_CONFIG_PATH = path.join(GLOBAL_CONFIG_DIR, 'codemie-cli.config.json');
const LOCAL_CONFIG_PATH = path.join(TEST_DIR, 'project', '.codemie', 'codemie-cli.config.json');

describe('ConfigLoader - Project-Level Configuration', () => {
  beforeEach(async () => {
    // Create test directories
    await fs.mkdir(path.join(TEST_DIR, '.codemie'), { recursive: true });
    await fs.mkdir(path.join(TEST_DIR, 'project', '.codemie'), { recursive: true });

    // Mock getCodemieHome and getCodemiePath to use TEST_DIR
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(GLOBAL_CONFIG_DIR);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => {
      return path.join(GLOBAL_CONFIG_DIR, subpath);
    });

    // Clear any environment variables that might pollute tests
    delete process.env.CODEMIE_PROVIDER;
    delete process.env.CODEMIE_MODEL;
    delete process.env.CODEMIE_BASE_URL;
    delete process.env.CODEMIE_API_KEY;
    delete process.env.CODEMIE_TIMEOUT;
    delete process.env.CODEMIE_DEBUG;
    delete process.env.CODEMIE_PROFILE_CONFIG;
    delete process.env.CODEMIE_INTEGRATION_ID;
    delete process.env.CODEMIE_PROJECT;
    delete process.env.CODEMIE_URL;
  });

  afterEach(async () => {
    // Clean up test directories
    await fs.rm(TEST_DIR, { recursive: true, force: true });

    // Restore mocks
    vi.restoreAllMocks();
  });

  describe('initProjectConfig', () => {
    it('should create local config directory and file', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir);

      // Check that directory and file exist
      const configExists = await fs.access(LOCAL_CONFIG_PATH)
        .then(() => true)
        .catch(() => false);

      expect(configExists).toBe(true);
    });

    it('should create multi-provider config structure', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir);

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect(config.version).toBe(2);
      expect(config.activeProfile).toBe('default');
      expect(config.profiles).toBeDefined();
      expect(config.profiles.default).toBeDefined();
    });

    it('keeps the analytics setting a previous setup saved when it rewrites the project config', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(
        LOCAL_CONFIG_PATH,
        JSON.stringify({ version: 2, activeProfile: 'old', profiles: { old: {} }, analytics: { promptReduction: true } })
      );

      await ConfigLoader.initProjectConfig(workingDir, { profileName: 'new' });

      const config = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
      expect(config.activeProfile).toBe('new');
      expect(config.analytics).toEqual({ promptReduction: true });
    });

    it('writes no analytics key when the project config had none', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'old', profiles: { old: {} } }));

      await ConfigLoader.initProjectConfig(workingDir);

      const config = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
      expect(config.analytics).toBeUndefined();
    });

    it('does not overwrite an unreadable project config, and writes no setting of its own', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(LOCAL_CONFIG_PATH, '{ not json');

      await expect(ConfigLoader.initProjectConfig(workingDir)).rejects.toThrow(/not valid JSON/);

      expect(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8')).toBe('{ not json');
    });

    it('loads a project file that holds only the analytics setting, keeping it', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ analytics: { promptReduction: true } }));

      const config = await ConfigLoader.loadLocalMultiProviderConfig(workingDir);

      expect(config.profiles).toEqual({});
      expect(config.analytics).toEqual({ promptReduction: true });
      await expect(ConfigLoader.load(workingDir)).resolves.toBeDefined();
    });

    it('switches the profile in the global config when the project file holds only the analytics setting', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'g', profiles: { g: { name: 'g', provider: 'openai' }, h: { name: 'h', provider: 'openai' } } }));
      const projectFile = JSON.stringify({ analytics: { promptReduction: true } });
      await fs.writeFile(LOCAL_CONFIG_PATH, projectFile);

      await ConfigLoader.switchProfile('h', workingDir);

      expect(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8')).toBe(projectFile);
      expect(JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8')).activeProfile).toBe('h');
    });

    it('deletes a global profile when the project file holds only the analytics setting, leaving the file untouched', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'g', profiles: { g: { name: 'g', provider: 'openai' }, h: { name: 'h', provider: 'openai' } } }));
      const projectFile = JSON.stringify({ version: 2, analytics: { promptReduction: true } });
      await fs.writeFile(LOCAL_CONFIG_PATH, projectFile);

      await ConfigLoader.deleteProfile('h', workingDir);

      expect(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8')).toBe(projectFile);
      expect(Object.keys(JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8')).profiles)).toEqual(['g']);
    });

    it('does not count a project file that holds only the analytics setting as a profile store', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ version: 2, analytics: { promptReduction: true } }));
      expect(await ConfigLoader.hasLocalConfig(workingDir)).toBe(true);
      expect(await ConfigLoader.hasLocalProfileStore(workingDir)).toBe(false);

      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'p', profiles: { p: { name: 'p', provider: 'openai' } }, analytics: { promptReduction: true } }));
      expect(await ConfigLoader.hasLocalProfileStore(workingDir)).toBe(true);

      await fs.rm(LOCAL_CONFIG_PATH);
      expect(await ConfigLoader.hasLocalProfileStore(workingDir)).toBe(false);
    });

    it('treats the project reduction writer output as no profile store, and removing it leaves no project config', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      const { writeProjectReductionFlag, removeProjectReductionFlag } = await import('../analytics-reduction-setting.js');
      await writeProjectReductionFlag(workingDir);
      expect(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8')).toBe('{"version":2,"analytics":{"promptReduction":true}}');
      expect(await ConfigLoader.hasLocalProfileStore(workingDir)).toBe(false);

      await removeProjectReductionFlag(workingDir);
      expect(await ConfigLoader.hasLocalConfig(workingDir)).toBe(false);
    });

    it('still refuses to delete a profile the project file does not hold when it has profiles of its own', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'g', profiles: { g: { name: 'g', provider: 'openai' } } }));
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ version: 2, activeProfile: 'p', profiles: { p: { name: 'p', provider: 'openai' } } }));

      await expect(ConfigLoader.deleteProfile('g', workingDir)).rejects.toThrow('Profile "g" not found in local config');
      expect(Object.keys(JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8')).profiles)).toEqual(['g']);
    });

    it('still rejects a project file with other unrecognised content', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ analytics: { promptReduction: true }, other: 1 }));

      await expect(ConfigLoader.loadLocalMultiProviderConfig(workingDir)).rejects.toThrow('Unrecognized config format');
    });

    it('should apply codeMieProject override into workspace, not the profile', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieProject: 'frontend-app'
      });

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect((config.profiles.default as any).codeMieProject).toBeUndefined();
      expect(config.workspace?.codeMieProject).toBe('frontend-app');
    });

    it('should apply codeMieIntegration override into workspace, not the profile', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      const integration: CodeMieIntegrationInfo = {
        id: 'integration-123',
        alias: 'frontend-team'
      };

      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieIntegration: integration
      });

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect((config.profiles.default as any).codeMieIntegration).toBeUndefined();
      expect(config.workspace?.codeMieIntegration).toEqual(integration);
    });

    it('should apply custom profile name', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        profileName: 'custom'
      });

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect(config.activeProfile).toBe('custom');
      expect(config.profiles.custom).toBeDefined();
    });

    it('should apply multiple overrides', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        profileName: 'work',
        codeMieProject: 'backend-service',
        codeMieIntegration: { id: 'backend-123', alias: 'backend-team' },
        model: 'claude-3-5-sonnet'
      });

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect(config.activeProfile).toBe('work');
      expect((config.profiles.work as any).codeMieProject).toBeUndefined();
      expect((config.profiles.work as any).codeMieIntegration).toBeUndefined();
      expect(config.workspace?.codeMieProject).toBe('backend-service');
      expect(config.workspace?.codeMieIntegration).toEqual({
        id: 'backend-123',
        alias: 'backend-team'
      });
      expect(config.profiles.work.model).toBe('claude-3-5-sonnet');
    });
  });

  describe('hasLocalConfig / hasProjectConfig', () => {
    it('should return true when local config exists', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir);

      const hasLocal = await ConfigLoader.hasLocalConfig(workingDir);
      const hasProject = await ConfigLoader.hasProjectConfig(workingDir);

      expect(hasLocal).toBe(true);
      expect(hasProject).toBe(true);
    });

    it('should return false when local config does not exist', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      const hasLocal = await ConfigLoader.hasLocalConfig(workingDir);
      const hasProject = await ConfigLoader.hasProjectConfig(workingDir);

      expect(hasLocal).toBe(false);
      expect(hasProject).toBe(false);
    });
  });

  describe('loadWithSources', () => {
    it('should return ConfigWithSources structure', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      const result = await ConfigLoader.loadWithSources(workingDir);

      expect(result.config).toBeDefined();
      expect(result.hasLocalConfig).toBeDefined();
      expect(result.sources).toBeDefined();
      expect(typeof result.hasLocalConfig).toBe('boolean');
    });

    it('should track sources correctly for default values', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      const result = await ConfigLoader.loadWithSources(workingDir);

      // Should have sources tracked
      expect(result.sources).toBeDefined();
      expect(typeof result.sources).toBe('object');

      // Timeout and debug should have some source
      if (result.sources.timeout) {
        expect(['default', 'global', 'env']).toContain(result.sources.timeout.source);
      }
      if (result.sources.debug !== undefined) {
        expect(['default', 'global', 'env']).toContain(result.sources.debug.source);
      }
    });

    it('should detect local config existence', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieProject: 'test-project'
      });

      const result = await ConfigLoader.loadWithSources(workingDir);

      expect(result.hasLocalConfig).toBe(true);
    });

    it('should track project-level overrides', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieProject: 'frontend-app',
        model: 'claude-3-5-sonnet'
      });

      const result = await ConfigLoader.loadWithSources(workingDir);

      // codeMieProject should be from project config (no env var for this)
      expect(result.sources.codeMieProject?.source).toBe('project');
      expect(result.sources.codeMieProject?.value).toBe('frontend-app');

      // Model might be overridden by env var, but should at least be tracked
      expect(result.sources.model).toBeDefined();
      if (result.sources.model?.source === 'project') {
        expect(result.sources.model?.value).toBe('claude-3-5-sonnet');
      }
    });

    it('should prioritize CLI overrides over project config', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        model: 'claude-3-5-sonnet'
      });

      const result = await ConfigLoader.loadWithSources(workingDir, {
        model: 'claude-opus-4'
      });

      expect(result.sources.model?.source).toBe('cli');
      expect(result.sources.model?.value).toBe('claude-opus-4');
    });
  });

  describe('Priority System', () => {
    it('should follow priority: cli > env > project > global > default', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      // Create global config with default profile
      const globalConfig: MultiProviderConfig = {
        version: 2,
        activeProfile: 'default',
        profiles: {
          default: {
            provider: 'openai',
            model: 'gpt-4',
            timeout: 60000
          }
        }
      };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalConfig, null, 2));

      // Create local config with project override
      await ConfigLoader.initProjectConfig(workingDir, {
        model: 'claude-3-5-sonnet',
        codeMieProject: 'frontend-app'
      });

      // Load with CLI override
      const result = await ConfigLoader.loadWithSources(workingDir, {
        model: 'claude-opus-4'
      });

      // Verify priorities
      expect(result.sources.model?.value).toBe('claude-opus-4'); // CLI wins
      expect(result.sources.model?.source).toBe('cli');

      expect(result.sources.codeMieProject?.value).toBe('frontend-app'); // Project
      expect(result.sources.codeMieProject?.source).toBe('project');

      // Verify timeout source (value may vary based on actual global config)
      expect(['default', 'global', 'env']).toContain(result.sources.timeout?.source || 'default');
    });
  });

  describe('Field Override Behavior', () => {
    it('should override codeMieProject field from global config', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      // Global config
      const globalConfig: MultiProviderConfig = {
        version: 2,
        activeProfile: 'default',
        profiles: {
          default: {
            provider: 'bedrock',
            model: 'claude-3-5-sonnet',
            codeMieProject: 'global-project'
          }
        }
      };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalConfig, null, 2));

      // Local config overrides codeMieProject
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieProject: 'frontend-app'
      });

      const result = await ConfigLoader.loadWithSources(workingDir);

      // codeMieProject should be overridden
      expect(result.sources.codeMieProject?.value).toBe('frontend-app');
      expect(result.sources.codeMieProject?.source).toBe('project');

      // Verify result has config (even if some sources might be undefined in clean CI)
      expect(result.config).toBeDefined();
      expect(result.hasLocalConfig).toBe(true);
    });

    it('should override codeMieIntegration field', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      // Global config
      const globalConfig: MultiProviderConfig = {
        version: 2,
        activeProfile: 'default',
        profiles: {
          default: {
            codeMieIntegration: {
              id: 'global-integration-123',
              alias: 'company-wide'
            }
          }
        }
      };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalConfig, null, 2));

      // Local config overrides integration
      const localIntegration: CodeMieIntegrationInfo = {
        id: 'frontend-integration-456',
        alias: 'frontend-team'
      };
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieIntegration: localIntegration
      });

      const result = await ConfigLoader.loadWithSources(workingDir);

      expect(result.sources.codeMieIntegration?.value).toEqual(localIntegration);
      expect(result.sources.codeMieIntegration?.source).toBe('project');
    });

    it('should allow partial overrides (only some fields)', async () => {
      const workingDir = path.join(TEST_DIR, 'project');

      // Global config with multiple fields
      const globalConfig: MultiProviderConfig = {
        version: 2,
        activeProfile: 'default',
        profiles: {
          default: {
            provider: 'bedrock',
            model: 'claude-3-5-sonnet',
            codeMieProject: 'global-project',
            codeMieIntegration: {
              id: 'global-123',
              alias: 'global'
            },
            timeout: 60000
          }
        }
      };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalConfig, null, 2));

      // Local config overrides only codeMieProject
      await ConfigLoader.initProjectConfig(workingDir, {
        codeMieProject: 'frontend-app'
      });

      const result = await ConfigLoader.loadWithSources(workingDir);

      // Only codeMieProject should be from project
      expect(result.sources.codeMieProject?.source).toBe('project');
      expect(result.sources.codeMieProject?.value).toBe('frontend-app');

      // Verify result structure (sources may vary in clean CI environment)
      expect(result.config).toBeDefined();
      expect(result.hasLocalConfig).toBe(true);
      expect(result.sources).toBeDefined();
    });
  });

  describe('saveProfile / initProjectConfig — workspace split', () => {
    it('saveProfile keeps CodeMie identity on profiles[name] and routes only tooling fields to the global workspace', async () => {
      await ConfigLoader.saveProfile('p1', {
        provider: 'ai-run-sso',
        codeMieUrl: 'https://x',
        codeMieProject: 'proj',
        claudeAutocompactPct: 70
      } as any);

      const content = await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect(config.profiles.p1.codeMieUrl).toBe('https://x');
      expect(config.profiles.p1.codeMieProject).toBe('proj');
      expect(config.profiles.p1.provider).toBe('ai-run-sso');
      expect(config.workspace?.codeMieUrl).toBeUndefined();
      expect(config.workspace?.codeMieProject).toBeUndefined();
      expect(config.workspace?.claudeAutocompactPct).toBe(70);
      expect((config.profiles.p1 as any).claudeAutocompactPct).toBeUndefined();
    });

    it('initProjectConfig routes workspace fields into the local scope workspace, not into profiles[name]', async () => {
      const workingDir = path.join(TEST_DIR, 'project');
      await ConfigLoader.initProjectConfig(workingDir, {
        profileName: 'p1',
        codeMieProject: 'proj'
      });

      const content = await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8');
      const config: MultiProviderConfig = JSON.parse(content);

      expect((config.profiles.p1 as any).codeMieProject).toBeUndefined();
      expect(config.workspace?.codeMieProject).toBe('proj');
    });
  });
});

describe('ConfigLoader - workspace resolution and project-only composition', () => {
  describe('load with selected global and local team profiles', () => {
    // ConfigLoader.GLOBAL_CONFIG and .GLOBAL_CONFIG_DIR are static class fields
    // evaluated at module load time, so vi.spyOn(paths, ...) in beforeEach is
    // too late to redirect them. Save the originals and override the statics
    // directly per-test to point at the temp dir.
    const ORIGINAL_GLOBAL_CONFIG = (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG;
    const ORIGINAL_GLOBAL_CONFIG_DIR = (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR;

    beforeEach(async () => {
      await fs.mkdir(path.join(TEST_DIR, '.codemie'), { recursive: true });
      await fs.mkdir(path.join(TEST_DIR, 'project', '.codemie'), { recursive: true });

      vi.spyOn(paths, 'getCodemieHome').mockReturnValue(GLOBAL_CONFIG_DIR);
      vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => {
        return path.join(GLOBAL_CONFIG_DIR, subpath);
      });
      (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG = GLOBAL_CONFIG_PATH;
      (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR = GLOBAL_CONFIG_DIR;

      delete process.env.CODEMIE_PROVIDER;
      delete process.env.CODEMIE_MODEL;
      delete process.env.CODEMIE_BASE_URL;
      delete process.env.CODEMIE_API_KEY;
      delete process.env.CODEMIE_TIMEOUT;
      delete process.env.CODEMIE_DEBUG;
      delete process.env.CODEMIE_PROFILE_CONFIG;
      delete process.env.CODEMIE_INTEGRATION_ID;
      delete process.env.CODEMIE_PROJECT;
      delete process.env.CODEMIE_URL;
    });

    afterEach(async () => {
      // The logger keeps its log file under TEST_DIR open; Windows cannot remove it while open.
      await logger.close();
      await fs.rm(TEST_DIR, { recursive: true, force: true });
      vi.restoreAllMocks();
      (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG = ORIGINAL_GLOBAL_CONFIG;
      (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR = ORIGINAL_GLOBAL_CONFIG_DIR;
    });

    async function writeGlobal(
      activeProfile: string,
      profiles: Record<string, Partial<MultiProviderConfig['profiles'][string]>>
    ) {
      const config: MultiProviderConfig = {
        version: 2,
        activeProfile,
        profiles: profiles as MultiProviderConfig['profiles']
      };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(config, null, 2));
    }

    async function writeLocal(
      activeProfile: string,
      profiles: Record<string, Partial<MultiProviderConfig['profiles'][string]>>
    ) {
      const config: MultiProviderConfig = {
        version: 2,
        activeProfile,
        profiles: profiles as MultiProviderConfig['profiles']
      };
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(config, null, 2));
    }

    it('keeps a globally defined profile selected by local activeProfile when --profile is omitted', async () => {
      await writeGlobal('global-default', {
        'global-default': {
          provider: 'ai-run-sso',
          codeMieUrl: 'https://prod.example.com',
          codeMieProject: 'global-default-project',
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'global-default-model',
          name: 'global-default'
        },
        'selected-profile': {
          provider: 'ai-run-sso',
          codeMieUrl: 'https://prod.example.com',
          codeMieProject: 'selected-project',
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'selected-model',
          name: 'selected-profile'
        }
      });
      await writeLocal('selected-profile', {
        'local-team-profile': {
          provider: 'ai-run-sso',
          codeMieUrl: 'https://prod.example.com',
          codeMieProject: 'local-team-project',
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'local-team-model',
          name: 'local-team-profile'
        }
      });

      const cfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'));

      expect(cfg.name).toBe('selected-profile');
      expect(cfg.model).toBe('selected-model');
      expect(cfg.codeMieProject).toBe('selected-project');
    });

    it('drops project context when --profile targets a different CodeMie URL', async () => {
      await writeGlobal('preview', {
        preview: {
          provider: 'ai-run-sso',
          codeMieUrl: 'https://preview.example.com',
          baseUrl: 'https://preview.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'preview'
        }
      });
      await writeLocal('team-prod', {
        'team-prod': {
          provider: 'ai-run-sso',
          codeMieUrl: 'https://prod.example.com',
          codeMieProject: 'prod-proj',
          codeMieIntegration: 'prod-int' as unknown as CodeMieIntegrationInfo,
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'team-prod'
        }
      });

      const cfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'), { name: 'preview' });

      expect(cfg.codeMieUrl).toBe('https://preview.example.com');
      expect(cfg.codeMieProject).toBeUndefined();
      expect(cfg.codeMieIntegration).toBeUndefined();
    });

    it('resolves workspace from the local scope, overriding the global scope entirely (whole-object override)', async () => {
      await writeGlobal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieProject: 'global-proj', codeMieUrl: 'https://global.example.com' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      await writeLocal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });
      const localRaw = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
      localRaw.workspace = { codeMieProject: 'local-proj' };
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(localRaw, null, 2));

      const cfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'));

      // Whole-object override: the local workspace object wins outright — the
      // global workspace's codeMieUrl must NOT leak in alongside it.
      expect(cfg.codeMieProject).toBe('local-proj');
      expect(cfg.codeMieUrl).toBeUndefined();
    });

    it('falls back to the global scope workspace entirely when the local scope has no workspace defined', async () => {
      await writeGlobal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieProject: 'global-proj', codeMieUrl: 'https://global.example.com' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      await writeLocal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });

      const cfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'));

      expect(cfg.codeMieProject).toBe('global-proj');
      expect(cfg.codeMieUrl).toBe('https://global.example.com');
    });

    it('does not crash and falls back to the global workspace when the local config has an explicit "workspace": null', async () => {
      await writeGlobal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieProject: 'global-proj', codeMieUrl: 'https://global.example.com' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      await writeLocal('personal-anthropic', {
        'personal-anthropic': {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'personal-anthropic'
        }
      });
      // A hand-edited or externally-written local config with a literal `null`
      // workspace: null !== undefined, so a naive `!== undefined` check would treat
      // it as "defined" and return it as-is, crashing removeUndefined()'s
      // Object.entries(null) downstream.
      const localRaw = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
      localRaw.workspace = null;
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(localRaw, null, 2));

      await expect(ConfigLoader.load(path.join(TEST_DIR, 'project'))).resolves.toMatchObject({
        codeMieProject: 'global-proj',
        codeMieUrl: 'https://global.example.com'
      });
    });

    it('switching the selected global profile does not drop workspace context', async () => {
      await writeGlobal('codemie-sso', {
        'codemie-sso': {
          provider: 'ai-run-sso',
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'codemie-sso'
        },
        anthropic: {
          provider: 'anthropic-subscription',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          name: 'anthropic'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieProject: 'shared-proj' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      const ssoCfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'), { name: 'codemie-sso' });
      const anthropicCfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'), { name: 'anthropic' });

      expect(ssoCfg.codeMieProject).toBe('shared-proj');
      expect(anthropicCfg.codeMieProject).toBe('shared-proj');
    });

    it('loadWithSources reports a global-only workspace value with source "global", not "project"', async () => {
      await writeGlobal('preview', {
        preview: {
          provider: 'ai-run-sso',
          baseUrl: 'https://preview.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'preview'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieUrl: 'https://global-workspace.example.com' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      // No local .codemie/ config written — the resolved workspace can only have
      // come from the global scope, so --show-sources must label it 'global'.
      const { config: merged, sources } = await ConfigLoader.loadWithSources(
        path.join(TEST_DIR, 'project'),
        { name: 'preview' }
      );

      expect(merged.codeMieUrl).toBe('https://global-workspace.example.com');
      expect(sources['codeMieUrl']?.source).toBe('global');
    });

    it('loadWithSources reports a local-scope workspace value with source "project"', async () => {
      await writeGlobal('preview', {
        preview: {
          provider: 'ai-run-sso',
          baseUrl: 'https://preview.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'preview'
        }
      });
      const globalRaw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
      globalRaw.workspace = { codeMieUrl: 'https://global-workspace.example.com' };
      await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(globalRaw, null, 2));

      await writeLocal('preview', {
        preview: {
          provider: 'ai-run-sso',
          baseUrl: 'https://preview.example.com/code-assistant-api',
          model: 'claude-sonnet-4-6',
          name: 'preview'
        }
      });
      const localRaw = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
      localRaw.workspace = { codeMieUrl: 'https://local-workspace.example.com' };
      await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(localRaw, null, 2));

      const { config: merged, sources } = await ConfigLoader.loadWithSources(
        path.join(TEST_DIR, 'project'),
        { name: 'preview' }
      );

      expect(merged.codeMieUrl).toBe('https://local-workspace.example.com');
      expect(sources['codeMieUrl']?.source).toBe('project');
    });

    it('writes the profile-protection debug line to the logger console stream, not stdout', async () => {
      await writeGlobal('dbg', {
        dbg: {
          provider: 'ai-run-sso',
          baseUrl: 'https://prod.example.com/code-assistant-api',
          model: 'profile-model',
          name: 'dbg',
          debug: true
        }
      });
      process.env.CODEMIE_MODEL = 'env-model';
      const stream = new PassThrough();
      let captured = '';
      stream.on('data', (chunk: Buffer) => { captured += chunk.toString(); });
      const stdoutSpy = vi.spyOn(process.stdout, 'write');
      logger.setConsoleStream(stream);
      try {
        const cfg = await ConfigLoader.load(path.join(TEST_DIR, 'project'), { name: 'dbg' });
        expect(cfg.model).toBe('profile-model');
      } finally {
        logger.setConsoleStream(process.stdout);
        delete process.env.CODEMIE_MODEL;
      }

      const line = '[ConfigLoader] Profile protection: filtered environment vars: model';
      expect(captured).toContain(line);
      const stdoutText = stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(stdoutText).not.toContain(line);
    });

    describe('linked .codemie project vs global profile (one policy for managed and native)', () => {
      const workingDir = path.join(TEST_DIR, 'project');

      async function setup(globalProject?: string, localProject?: string, localUrl?: string) {
        await writeGlobal('g', { g: { provider: 'ai-run-sso', model: 'm', name: 'g' } });
        if (globalProject) {
          const raw = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, 'utf-8'));
          raw.workspace = { codeMieProject: globalProject, codeMieUrl: 'https://g.example.com' };
          await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(raw));
        }
        if (localProject) {
          await writeLocal('other', { other: { name: 'other' } });
          const raw = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
          raw.workspace = { codeMieProject: localProject, ...(localUrl && { codeMieUrl: localUrl }) };
          await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(raw));
        }
      }

      it('a global profile keeps the global workspace project even beside a linked folder (any URL)', async () => {
        for (const url of [undefined, 'https://prod.example.com', 'https://G.example.com/']) {
          await setup('global-proj', 'linked-proj', url);
          const res = await ConfigLoader.resolveProfileIdentity(workingDir, 'g');
          expect(res.workspace).toMatchObject({ codeMieProject: 'global-proj', codeMieUrl: 'https://g.example.com' });
          expect((await ConfigLoader.load(workingDir, { name: 'g' })).codeMieProject).toBe('global-proj');
          expect(res.projectOrigin).toBe('profile');
        }
      });

      it('isLocalProfile: false for a global profile beside a linked workspace-only .codemie', async () => {
        await setup('global-proj', 'linked-proj');
        expect(await ConfigLoader.isLocalProfile(workingDir, 'g')).toBe(false);
      });

      it('no linked project: profile origin', async () => {
        await setup('global-proj');
        expect((await ConfigLoader.resolveProfileIdentity(workingDir, 'g')).identity.codeMieProject).toBe('global-proj');
        expect((await ConfigLoader.resolveProfileIdentity(workingDir, 'g')).projectOrigin).toBe('profile');
      });

      it('a local profile without a local workspace inherits the global project: profile origin', async () => {
        await setup('global-proj');
        await writeLocal('g', { g: { name: 'g', provider: 'ai-run-sso', model: 'm' } });
        expect(await ConfigLoader.isLocalProfile(workingDir, 'g')).toBe(true);
        expect((await ConfigLoader.resolveProfileIdentity(workingDir, 'g')).projectOrigin).toBe('profile');
      });

      it('a local profile beside a local workspace project is a linked folder', async () => {
        await setup('global-proj', 'linked-proj');
        await writeLocal('g', { g: { name: 'g', provider: 'ai-run-sso', model: 'm' } });
        const raw = JSON.parse(await fs.readFile(LOCAL_CONFIG_PATH, 'utf-8'));
        await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify({ ...raw, workspace: { codeMieProject: 'linked-proj' } }));
        const res = await ConfigLoader.resolveProfileIdentity(workingDir, 'g');
        expect(res.workspace.codeMieProject).toBe('linked-proj');
        expect(res.projectOrigin).toBe('linked_folder');
      });

      it('no project anywhere: none', async () => {
        await setup();
        expect((await ConfigLoader.resolveProfileIdentity(workingDir, 'g')).projectOrigin).toBe('none');
      });
    });

    describe('ignoreLocalProfile load option', () => {
      const workingDir = path.join(TEST_DIR, 'project');

      it('returns the global profile even when a local profile has the same name and is active', async () => {
        await writeGlobal('work', { work: { provider: 'ai-run-sso', model: 'global-model', name: 'work' } });
        await writeLocal('work', { work: { provider: 'ai-run-sso', model: 'local-model', name: 'work' } });

        expect((await ConfigLoader.load(workingDir, { name: 'work' }, workingDir)).model).toBe('local-model');
        expect(
          (await ConfigLoader.load(workingDir, { name: 'work' }, workingDir, { ignoreLocalProfile: true })).model
        ).toBe('global-model');
      });

      it('ignores the local activeProfile overlay when a global profile is named', async () => {
        await writeGlobal('work', { work: { provider: 'ai-run-sso', model: 'global-model', name: 'work' } });
        await writeLocal('team', { team: { provider: 'ai-run-sso', model: 'team-model', name: 'team' } });

        const config = await ConfigLoader.load(workingDir, { name: 'work' }, workingDir, { ignoreLocalProfile: true });
        expect(config.model).toBe('global-model');
        expect(config.name).toBe('work');
      });
    });
  });
});

describe('ConfigLoader - CODEMIE_MODEL override resolution', () => {
  const ORIGINAL_GLOBAL_CONFIG = (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG;
  const ORIGINAL_GLOBAL_CONFIG_DIR = (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR;
  const workingDir = path.join(TEST_DIR, 'project');
  let envBefore: NodeJS.ProcessEnv;

  async function writeConfig(
    file: string,
    activeProfile: string,
    profiles: Record<string, Partial<MultiProviderConfig['profiles'][string]>>
  ): Promise<void> {
    const config = { version: 2, activeProfile, profiles };
    await fs.writeFile(file, JSON.stringify(config, null, 2));
  }

  beforeEach(async () => {
    envBefore = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('CODEMIE_') && key !== 'CODEMIE_HOME') delete process.env[key];
    }
    resetModelOriginRecords();
    await fs.mkdir(GLOBAL_CONFIG_DIR, { recursive: true });
    await fs.mkdir(path.join(workingDir, '.codemie'), { recursive: true });
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(GLOBAL_CONFIG_DIR);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => path.join(GLOBAL_CONFIG_DIR, subpath));
    (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG = GLOBAL_CONFIG_PATH;
    (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR = GLOBAL_CONFIG_DIR;
    await writeConfig(GLOBAL_CONFIG_PATH, 'p', { p: { provider: 'openai', model: 'stored-model', apiKey: 'sk-test' } });
  });

  afterEach(async () => {
    await logger.close();
    await fs.rm(TEST_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
    (ConfigLoader as unknown as { GLOBAL_CONFIG: string }).GLOBAL_CONFIG = ORIGINAL_GLOBAL_CONFIG;
    (ConfigLoader as unknown as { GLOBAL_CONFIG_DIR: string }).GLOBAL_CONFIG_DIR = ORIGINAL_GLOBAL_CONFIG_DIR;
    for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
    Object.assign(process.env, envBefore);
    resetModelOriginRecords();
  });

  it('labels a .env model "dotenv" and reports the profile model it replaced', async () => {
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_MODEL=dotenv-model\n');

    const { sources } = await ConfigLoader.loadWithSources(workingDir);
    expect(sources.model).toEqual({ value: 'dotenv-model', source: 'dotenv' });

    const config = await ConfigLoader.load(workingDir);
    expect(config.model).toBe('dotenv-model');
    expect(ConfigLoader.modelResolutionOf(config)).toEqual({ envModelUsed: true, profileModel: 'stored-model' });
  });

  it('still labels "dotenv" on a second load in the same process', async () => {
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_MODEL=dotenv-model\n');
    await ConfigLoader.load(workingDir);
    await ConfigLoader.load(workingDir);

    expect((await ConfigLoader.loadWithSources(workingDir)).sources.model?.source).toBe('dotenv');
  });

  it('labels a shell model "env"', async () => {
    process.env.CODEMIE_MODEL = 'shell-model';

    expect((await ConfigLoader.loadWithSources(workingDir)).sources.model).toEqual({ value: 'shell-model', source: 'env' });
    const config = await ConfigLoader.load(workingDir);
    expect(ConfigLoader.modelResolutionOf(config)).toEqual({ envModelUsed: true, profileModel: 'stored-model' });
  });

  it('lets the shell win over .env', async () => {
    process.env.CODEMIE_MODEL = 'shell-model';
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_MODEL=dotenv-model\n');

    expect((await ConfigLoader.loadWithSources(workingDir)).sources.model).toEqual({ value: 'shell-model', source: 'env' });
  });

  it('labels "env" once CODEMIE_MODEL was changed after .env was loaded', async () => {
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_MODEL=dotenv-model\n');
    await ConfigLoader.load(workingDir);
    process.env.CODEMIE_MODEL = 'later-model';

    expect((await ConfigLoader.loadWithSources(workingDir)).sources.model).toEqual({ value: 'later-model', source: 'env' });
  });

  it('labels every key .env supplies, and built-in defaults as "default"', async () => {
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_TIMEOUT=111\n');

    const { sources } = await ConfigLoader.loadWithSources(workingDir);
    expect(sources.timeout).toEqual({ value: 111, source: 'dotenv' });
    expect(sources.ignorePatterns?.source).toBe('default');
  });

  it('reads .env from envDir when it differs from the config dir', async () => {
    const envDir = path.join(workingDir, 'sub');
    await fs.mkdir(envDir, { recursive: true });
    await fs.writeFile(path.join(envDir, '.env'), 'CODEMIE_MODEL=sub-model\n');

    expect((await ConfigLoader.loadWithSources(workingDir, undefined, envDir)).sources.model).toEqual({
      value: 'sub-model',
      source: 'dotenv',
    });
  });

  it('does not use the env model when a profile is selected explicitly', async () => {
    process.env.CODEMIE_MODEL = 'shell-model';

    const config = await ConfigLoader.load(workingDir, { name: 'p' });
    expect(config.model).toBe('stored-model');
    expect(ConfigLoader.modelResolutionOf(config)).toEqual({ envModelUsed: false, profileModel: 'stored-model' });
  });

  it('reports no env model when CODEMIE_MODEL is not set', async () => {
    const config = await ConfigLoader.load(workingDir);
    expect(ConfigLoader.modelResolutionOf(config)).toEqual({ envModelUsed: false, profileModel: 'stored-model' });
  });

  it('reports the field-merged profile model for a local profile laid over a global one of the same name', async () => {
    await writeConfig(LOCAL_CONFIG_PATH, 'p', { p: { timeout: 5000 } as Partial<MultiProviderConfig['profiles'][string]> });
    process.env.CODEMIE_MODEL = 'shell-model';

    const config = await ConfigLoader.load(workingDir);
    expect(config.timeout).toBe(5000);
    expect(ConfigLoader.modelResolutionOf(config)).toEqual({ envModelUsed: true, profileModel: 'stored-model' });
  });

  it('has no resolution for a config object load() did not return', () => {
    expect(ConfigLoader.modelResolutionOf({ name: 'x' } as never)).toBeUndefined();
  });

  it('prints a .env value with the "(.env)" label', async () => {
    await fs.writeFile(path.join(workingDir, '.env'), 'CODEMIE_MODEL=dotenv-model\n');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    });

    await ConfigLoader.showWithSources(workingDir);

    // eslint-disable-next-line no-control-regex
    const modelLine = lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, '')).find((line) => line.includes('model:'));
    expect(modelLine).toContain('dotenv-model (.env)');
  });
});
