import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import dotenv from 'dotenv';
import chalk from 'chalk';
import {
  CodeMieConfigOptions,
  ProviderProfile,
  AgentModelSet,
  MultiProviderConfig,
  WorkspaceConfig,
  CodeMieIntegrationInfo,
  ConfigWithSource,
  ConfigWithSources,
  CodemieAssistant,
  CodemieSkill,
  StorageScope,
  StoredIdentity,
  IDENTITY_KEYS,
  isMultiProviderConfig,
  isLegacyConfig
} from '../env/types.js';
import { bindingLabel, type ProjectBindingState } from './project-binding.js';
import { envKeyId, isFromDotenv, recordDotenvValues } from './model-origin.js';
import { writeJsonFileAtomic } from './atomic-write.js';
import { ProviderRegistry } from '../providers/index.js';
import { getCodemieHome, getCodemiePath } from './paths.js';
import { ConfigurationError } from './errors.js';
import { logger } from './logger.js';

// Re-export for backward compatibility
export type { CodeMieConfigOptions, CodeMieIntegrationInfo, ConfigWithSource, ConfigWithSources };

export { StorageScope };

/** Where the resolved codeMieProject came from; consumed by the evidence record's `project_source`. */
export type ProjectOrigin = 'linked_folder' | 'profile' | 'none';

/** Which scope supplied the identity: repository config, global workspace (shared) or the profile itself. */
export type IdentitySource = 'project' | 'global' | 'profile';

/** The CodeMie identity trio as resolved for a session (never `null`). */
export interface ResolvedIdentity {
  codeMieUrl?: string;
  codeMieProject?: string;
  codeMieIntegration?: CodeMieIntegrationInfo;
}

/** Result of ConfigLoader.resolveProfileIdentity(). */
export interface ProfileIdentityResolution {
  state: ProjectBindingState;
  /** Resolved identity; absent keys mean none. */
  identity: ResolvedIdentity;
  /** Tooling-context workspace plus the resolved identity. */
  workspace: WorkspaceConfig;
  projectOrigin: ProjectOrigin;
  identitySource: IdentitySource;
  /** Scope whose `workspace` supplied the tooling context: the local one if defined, else global. */
  workspaceScope?: 'project' | 'global';
  isLocalProfile: boolean;
  /** Name of the profile the identity belongs to. */
  profileName?: string;
  /** The legacy shared (global workspace) identity, i.e. what the last setup saved. */
  shared: ResolvedIdentity;
  /** The global profile record's own stored `codeMieUrl` (global profiles only; no fallback). */
  ownCodeMieUrl?: string;
}

/** A stored profile record as runtime config: a `null` (off CodeMie) project becomes absent. */
export function toRuntimeProfile(record: ProviderProfile): Partial<CodeMieConfigOptions> {
  const { codeMieProject, ...rest } = record;
  return codeMieProject == null ? rest : { ...rest, codeMieProject };
}

/** How `load()` decided the model: whether the env layer supplied it, and the value before env. */
export interface ModelResolution {
  envModelUsed: boolean;
  profileModel?: string;
}

type ConfigSource = ConfigWithSource['source'];

interface LayeredResolution {
  config: CodeMieConfigOptions;
  sources: Record<string, ConfigWithSource>;
}

/** A merge in progress: each applied layer overrides earlier ones and records its source per key. */
interface LayerMerge extends LayeredResolution {
  apply(layer: unknown, source: ConfigSource | ((key: string) => ConfigSource)): void;
  drop(key: string): void;
}

const modelResolutions = new WeakMap<CodeMieConfigOptions, ModelResolution>();

/** A version-2 local file without an active profile (e.g. workspace only) is `partial`. */
type LocalConfigKind = 'empty' | 'complete' | 'partial' | 'unrecognised';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasProfiles(value: unknown): value is Record<string, ProviderProfile> {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function hasActiveProfile(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

type EnvValues = readonly (string | undefined)[];

interface EnvLayerField {
  vars: readonly string[];
  /** The config value for the variables' values, in `vars` order; `undefined` leaves the key unset. */
  read: (values: EnvValues) => unknown;
}

const envText = ([value]: EnvValues): string | undefined => value || undefined;
const envList = ([value]: EnvValues): string[] | undefined =>
  value ? value.split(',').map(s => s.trim()) : undefined;

/** Every config key the env layer can set, the CODEMIE_* variables feeding it, and how they are read. */
const ENV_LAYER: Record<string, EnvLayerField> = {
  provider: { vars: ['CODEMIE_PROVIDER'], read: envText },
  baseUrl: { vars: ['CODEMIE_BASE_URL'], read: envText },
  apiKey: { vars: ['CODEMIE_API_KEY'], read: envText },
  model: { vars: ['CODEMIE_MODEL'], read: envText },
  timeout: { vars: ['CODEMIE_TIMEOUT'], read: ([value]) => (value ? parseInt(value, 10) : undefined) },
  debug: { vars: ['CODEMIE_DEBUG'], read: ([value]) => (value ? value === 'true' : undefined) },
  allowedDirs: { vars: ['CODEMIE_ALLOWED_DIRS'], read: envList },
  ignorePatterns: { vars: ['CODEMIE_IGNORE_PATTERNS'], read: envList },
  codeMieUrl: { vars: ['CODEMIE_URL'], read: envText },
  authMethod: { vars: ['CODEMIE_AUTH_METHOD'], read: envText },
  codeMieIntegration: {
    vars: ['CODEMIE_INTEGRATION_ID', 'CODEMIE_INTEGRATION_ALIAS'],
    read: ([id, alias]) => (id || alias ? { id: id || '', alias: alias || '' } : undefined)
  }
};

/** Keys an explicit `--profile` keeps from the env layer unless the CLI sets them too. */
const PROFILE_PROTECTED_ENV_KEYS: readonly (keyof CodeMieConfigOptions)[] = [
  'baseUrl', 'apiKey', 'model', 'provider', 'codeMieUrl', 'authMethod', 'codeMieIntegration'
];

/** `dotenv` when every variable feeding the key still holds the value `.env` set, else `env`. */
function envLayerSource(key: string): ConfigSource {
  const feeding = (ENV_LAYER[key]?.vars ?? []).filter((name) => process.env[name]);
  return feeding.length > 0 && feeding.every((name) => isFromDotenv(name)) ? 'dotenv' : 'env';
}

function pickIdentity(source: Partial<WorkspaceConfig> | undefined): ResolvedIdentity {
  return {
    codeMieUrl: source?.codeMieUrl,
    codeMieProject: source?.codeMieProject || undefined,
    codeMieIntegration: source?.codeMieIntegration
  };
}

type ProfileModelFields = Pick<ProviderProfile, 'model' | 'agentModels'>;

/** Base agent name: ACP variants share their base agent's models. */
function baseAgentName(agent: string): string {
  return agent.endsWith('-acp') ? agent.slice(0, -'-acp'.length) : agent;
}

/** The agent's own model set on a per-agent profile, if setup configured it. */
export function resolveAgentModelSet(
  profile: Pick<ProviderProfile, 'agentModels'>,
  agent: string
): AgentModelSet | undefined {
  return profile.agentModels?.[baseAgentName(agent)];
}

/**
 * Normalize a profile's model list at read time.
 *
 * With `agent`, the list is that agent's own models. Without it, a per-agent profile yields the
 * union of every agent's models (in agent order). A legacy profile, or an agent the profile does
 * not configure, is read as `[model]`, so every consumer can rely on a normalized array.
 */
export function resolveProfileModels(profile: ProfileModelFields, agent?: string): string[] {
  const single = profile.model ? [profile.model] : [];
  if (!profile.agentModels) return single;
  if (agent) return resolveAgentModelSet(profile, agent)?.models ?? single;

  const union = [...new Set(Object.values(profile.agentModels).flatMap(set => set.models))];
  return union.length > 0 ? union : single;
}

/**
 * The profile as one agent sees it: its active model and only its own models. An agent the
 * profile does not configure keeps the top-level model and an empty map, so the profile still
 * reads as one set up per agent. Legacy profiles are returned unchanged.
 */
export function withAgentModelView<T extends ProfileModelFields>(config: T, agent: string): T {
  if (!config.agentModels) return config;
  const set = resolveAgentModelSet(config, agent);
  return set
    ? { ...config, model: set.activeModel, agentModels: { [baseAgentName(agent)]: set } }
    : { ...config, agentModels: {} };
}

/**
 * Unified configuration loader with priority system:
 * CLI args > Env vars > Project config > Global config > Defaults
 *
 * Supports both:
 * - Legacy single-provider config (version 1)
 * - Multi-provider profiles (version 2)
 */
export class ConfigLoader {
  // Lazy getters so tests that vi.spyOn(paths.getCodemieHome / getCodemiePath)
  // in beforeEach are honored — the previous static-initialized fields were
  // resolved once at class-load time (before any spy could apply), which made
  // the real ~/.codemie path leak into tests. Runtime resolution keeps the
  // production behavior identical and makes the class properly mockable.
  //
  // The setters exist so tests that already worked around the class-load-time
  // issue by overwriting the static value directly (see
  // config-project-override.test.ts "cross-env URL gate" suite) keep working.
  // Production code never assigns these.
  private static _globalConfigDirOverride: string | undefined;
  private static _globalConfigOverride: string | undefined;
  private static get GLOBAL_CONFIG_DIR(): string {
    return this._globalConfigDirOverride ?? getCodemieHome();
  }
  private static set GLOBAL_CONFIG_DIR(value: string) {
    this._globalConfigDirOverride = value;
  }
  private static get GLOBAL_CONFIG(): string {
    return this._globalConfigOverride ?? getCodemiePath('codemie-cli.config.json');
  }
  private static set GLOBAL_CONFIG(value: string) {
    this._globalConfigOverride = value;
  }
  private static LOCAL_CONFIG = '.codemie/codemie-cli.config.json';

  // Cache for multi-provider config
  private static multiProviderCache: MultiProviderConfig | null = null;

  static getConfigLocationLabel(scope: StorageScope, workingDir: string): string {
    return scope === StorageScope.LOCAL
      ? path.join(workingDir, this.LOCAL_CONFIG)
      : `global (${this.GLOBAL_CONFIG})`;
  }

  private static async loadConfigByScope(scope: StorageScope, workingDir: string): Promise<MultiProviderConfig> {
    return scope === StorageScope.GLOBAL
      ? this.loadMultiProviderConfig()
      : this.loadLocalMultiProviderConfig(workingDir);
  }

  private static async saveConfigByScope(scope: StorageScope, workingDir: string, config: MultiProviderConfig): Promise<void> {
    if (scope === StorageScope.GLOBAL) {
      await this.saveMultiProviderConfig(config);
    } else {
      await this.saveLocalMultiProviderConfig(workingDir, config);
    }
  }

  /**
   * Load configuration with proper priority:
   * CLI args > Env vars > Project config > Global config > Defaults
   */
  static async load(
    workingDir: string = process.cwd(),
    cliOverrides?: Partial<CodeMieConfigOptions>,
    envDir: string = workingDir
  ): Promise<CodeMieConfigOptions> {
    const { config } = await this.resolveLayered(workingDir, cliOverrides, envDir);
    return config;
  }

  /** How the model of a config returned by `load()` was decided; `undefined` for any other object. */
  static modelResolutionOf(config: CodeMieConfigOptions): ModelResolution | undefined {
    return modelResolutions.get(config);
  }

  /**
   * The one layer merge behind `load()` and `loadWithSources()`: each layer is applied
   * in priority order and every non-null key remembers the layer that set it last.
   */
  private static async resolveLayered(
    workingDir: string,
    cliOverrides: Partial<CodeMieConfigOptions> | undefined,
    envDir: string
  ): Promise<LayeredResolution> {
    const merge = this.createLayerMerge();

    // 5. Built-in defaults (lowest priority)
    merge.apply(
      {
        name: 'default',
        provider: 'openai',
        timeout: 0, // Unlimited timeout by default for long AI requests
        debug: false,
        allowedDirs: [],
        ignorePatterns: ['node_modules', '.git', 'dist', 'build']
      },
      'default'
    );

    const selectedProfileName = await this.resolveProfileName(workingDir, cliOverrides?.name);

    // Determine which local profile to overlay. The local activeProfile represents the
    // team's project defaults for this repository. When a different global profile is
    // selected via --profile, those project defaults should still apply unless the
    // repository explicitly defines an override for the selected profile name.
    const localProfileName = await this.resolveLocalProfileName(workingDir, selectedProfileName);

    // 4. Global config (~/.codemie/codemie-cli.config.json)
    merge.apply(await this.loadGlobalConfigProfile(selectedProfileName), 'global');

    // 3. Project-local config (.codemie/codemie-cli.config.json) — provider identity
    // (name/model/baseUrl/apiKey/etc.). Repo/tooling-context fields no longer live on
    // the profile; they resolve independently below via resolveWorkspace().
    const localConfig = await this.loadLocalConfigProfile(workingDir, localProfileName);

    // When the selected global profile differs from the team's local profile, the local
    // team profile must not replace provider, model, or credentials — apply none of it.
    const applyProjectOnly = Boolean(
      selectedProfileName && localProfileName && selectedProfileName !== localProfileName
    );
    const effectiveLocalConfig = applyProjectOnly ? {} : localConfig;

    merge.apply(effectiveLocalConfig, 'project');

    const identityIsAuthoritative = await this.applyWorkspaceLayers(
      merge,
      workingDir,
      { selectedName: selectedProfileName, localName: localProfileName, isLocalProfile: Object.keys(effectiveLocalConfig).length > 0 }
    );
    const preEnvModel = merge.config.model;

    // 2. Environment variables (load .env first if in project)
    await this.loadDotenv(envDir);
    merge.apply(this.envLayer(cliOverrides, identityIsAuthoritative, merge.config.debug), envLayerSource);

    // 1. CLI arguments (highest priority)
    if (cliOverrides) {
      merge.apply(cliOverrides, 'cli');
    }

    const modelSource = merge.sources.model?.source;
    modelResolutions.set(merge.config, {
      envModelUsed: modelSource === 'env' || modelSource === 'dotenv',
      profileModel: preEnvModel
    });
    return { config: merge.config, sources: merge.sources };
  }

  private static createLayerMerge(): LayerMerge {
    const config = {} as CodeMieConfigOptions;
    const sources: Record<string, ConfigWithSource> = {};
    return {
      config,
      sources,
      apply: (layer, source) => {
        const values: Record<string, unknown> = this.removeUndefined(layer);
        Object.assign(config, values);
        for (const [key, value] of Object.entries(values)) {
          if (value !== null) sources[key] = { value, source: typeof source === 'function' ? source(key) : source };
        }
      },
      drop: (key) => {
        delete (config as Record<string, unknown>)[key];
        delete sources[key];
      }
    };
  }

  /**
   * Workspace fields: tooling context by whole-object override (local scope, else
   * global); CodeMie identity only from resolveProfileIdentity(). For a global
   * profile the raw record's identity keys are removed first, so a stored
   * `codeMieProject: null` (or a stale URL on a `none` record) never survives.
   *
   * @returns Whether the identity is authoritative (`own`/`none`), so env must not supply it
   */
  private static async applyWorkspaceLayers(
    merge: LayerMerge,
    workingDir: string,
    names: { selectedName?: string; localName?: string; isLocalProfile: boolean }
  ): Promise<boolean> {
    const resolution = await this.resolveIdentityFor(workingDir, names);
    const identityIsAuthoritative = resolution.state === 'own' || resolution.state === 'none';
    if (!resolution.isLocalProfile || identityIsAuthoritative) {
      for (const key of IDENTITY_KEYS) merge.drop(key);
    }
    // Tooling context is labelled by the scope that supplied it (resolveWorkspace()'s
    // local-else-global rule); identity by the scope of the profile in use.
    const toolingWorkspace: Record<string, unknown> = { ...resolution.workspace };
    const identityWorkspace: Record<string, unknown> = {};
    for (const key of IDENTITY_KEYS) {
      if (toolingWorkspace[key] !== undefined) identityWorkspace[key] = toolingWorkspace[key];
      delete toolingWorkspace[key];
    }
    merge.apply(toolingWorkspace, resolution.workspaceScope ?? 'global');
    merge.apply(identityWorkspace, resolution.identitySource);
    return identityIsAuthoritative;
  }

  /**
   * The env layer as load() applies it. An `own`/`none` profile takes identity only from
   * the resolver: inherited CODEMIE_URL / CODEMIE_INTEGRATION_* (another session, a shell
   * export) are ignored. An explicit `--profile` keeps its profile-specific keys unless the
   * CLI sets them too, so the environment cannot contaminate the selected profile.
   */
  private static envLayer(
    cliOverrides: Partial<CodeMieConfigOptions> | undefined,
    identityIsAuthoritative: boolean,
    debug: boolean | undefined
  ): Partial<CodeMieConfigOptions> {
    const envConfig = this.loadFromEnv();
    if (identityIsAuthoritative) {
      delete envConfig.codeMieUrl;
      delete envConfig.codeMieIntegration;
    }
    if (!cliOverrides?.name) return envConfig;

    const filtered = PROFILE_PROTECTED_ENV_KEYS.filter((key) => !cliOverrides[key] && envConfig[key]);
    for (const key of filtered) delete envConfig[key];
    if (filtered.length > 0 && debug) {
      logger.status(`[ConfigLoader] Profile protection: filtered environment vars: ${filtered.join(', ')}`);
    }
    return envConfig;
  }

  /** Load `<envDir>/.env` without overwriting set keys, and record the keys it added. */
  private static async loadDotenv(envDir: string): Promise<void> {
    const envPath = path.join(envDir, '.env');
    try {
      await fs.access(envPath);
      const present = new Set(Object.keys(process.env).map(envKeyId));
      const { parsed } = dotenv.config({ path: envPath });
      recordDotenvValues(
        Object.fromEntries(Object.entries(parsed ?? {}).filter(([key]) => !present.has(envKeyId(key))))
      );
    } catch {
      // No .env file, that's fine
    }
  }

  /**
   * Resolve the workspace-level (repo/tooling-context) configuration for a working
   * directory, by whole-object override: the local scope's `workspace` if it is
   * defined, else the global scope's, else `{}`. Never mixes fields between scopes —
   * this is what lets switching the active profile keep workspace context intact.
   */
  static async resolveWorkspace(workingDir: string): Promise<WorkspaceConfig> {
    // `!= null` (loose) deliberately also excludes an explicit `"workspace": null` —
    // e.g. from a hand-edited or externally-written config file — which is not a
    // valid WorkspaceConfig object and must fall back to the next scope rather than
    // being treated as "defined" and passed downstream to Object.entries().
    const localMultiConfig = await this.loadLocalMultiProviderConfig(workingDir);
    if (localMultiConfig.workspace != null) {
      return localMultiConfig.workspace;
    }

    const globalMultiConfig = await this.loadMultiProviderConfig();
    return globalMultiConfig.workspace ?? {};
  }

  /**
   * Single resolver for the CodeMie identity (URL, project, integration) of the
   * profile in use, plus the binding state that says how it was decided
   * (EPMCDME-15411). Replaces the former resolveProfileWorkspace(),
   * resolveProjectOrigin() and resolveIdentitySource().
   *
   * Global profile of a project-carrying provider (see carriesCodeMieProject):
   * - `own`: a string `codeMieProject` on the profile. Project and integration come
   *   from the profile only (an absent integration means none); URL is the
   *   profile's own, else the shared one.
   * - `none`: `codeMieProject: null`. No URL, project or integration.
   * - `unowned`: anything else. Shared (last setup) project and integration; URL is
   *   the profile's own, else the shared one.
   * Global profile of another provider: `not-applicable`, shared trio as before.
   *
   * Local profile: `local`, identity from resolveWorkspace() (local scope, else
   * global) — unchanged — except that a same-named global `own`/`none` profile
   * supplies identity when the local scope has no project.
   *
   * @param profileName - Explicit profile name (e.g. `--profile`); else the active one
   */
  static async resolveProfileIdentity(
    workingDir: string,
    profileName?: string
  ): Promise<ProfileIdentityResolution> {
    const selectedName = await this.resolveProfileName(workingDir, profileName);
    const localName = await this.resolveLocalProfileName(workingDir, selectedName);
    const isLocalProfile = !(selectedName && localName && selectedName !== localName)
      && Object.keys(await this.loadLocalConfigProfile(workingDir, localName)).length > 0;
    return this.resolveIdentityFor(workingDir, { selectedName, localName, isLocalProfile });
  }

  /** resolveProfileIdentity() for profile names load() has already resolved (avoids re-reading the local config). */
  private static async resolveIdentityFor(
    workingDir: string,
    names: { selectedName?: string; localName?: string; isLocalProfile: boolean }
  ): Promise<ProfileIdentityResolution> {
    const { selectedName, localName, isLocalProfile } = names;
    const globalMulti = await this.loadMultiProviderConfig();
    const localMulti = await this.loadLocalMultiProviderConfig(workingDir);
    const workspace: WorkspaceConfig = localMulti.workspace != null
      ? localMulti.workspace
      : (globalMulti.workspace ?? {});
    const localProject = localMulti.workspace?.codeMieProject;
    const shared = pickIdentity(globalMulti.workspace);

    const tooling: WorkspaceConfig = { ...workspace };
    for (const key of IDENTITY_KEYS) delete tooling[key];
    const finish = (
      state: ProjectBindingState,
      identity: ResolvedIdentity,
      projectOrigin: ProjectOrigin,
      identitySource: IdentitySource,
      resolvedName: string | undefined
    ): ProfileIdentityResolution => ({
      state,
      identity: this.removeUndefined(identity),
      workspace: { ...tooling, ...this.removeUndefined(identity) },
      projectOrigin,
      identitySource,
      workspaceScope: localMulti.workspace != null ? 'project' : 'global',
      isLocalProfile,
      profileName: resolvedName,
      shared
    });

    if (isLocalProfile) {
      const sameNamedGlobal = localName ? globalMulti.profiles?.[localName] : undefined;
      const globalState = sameNamedGlobal ? this.classifyGlobalProfile(sameNamedGlobal) : undefined;
      if (!localProject && (globalState === 'own' || globalState === 'none')) {
        const identity = this.globalProfileIdentity(sameNamedGlobal!, globalState, shared);
        return finish(globalState, identity, identity.codeMieProject ? 'profile' : 'none', 'profile', localName);
      }
      const identity = pickIdentity(workspace);
      const origin: ProjectOrigin = !identity.codeMieProject ? 'none' : localProject ? 'linked_folder' : 'profile';
      return finish('local', identity, origin, localMulti.workspace != null ? 'project' : 'global', localName);
    }

    const resolvedName = selectedName ?? globalMulti.activeProfile;
    const record = resolvedName ? globalMulti.profiles?.[resolvedName] : undefined;
    const state: ProjectBindingState = record ? this.classifyGlobalProfile(record) : 'not-applicable';
    const identity = record ? this.globalProfileIdentity(record, state, shared) : { ...shared };

    return {
      ...finish(
        state,
        identity,
        identity.codeMieProject ? 'profile' : 'none',
        state === 'own' || state === 'none' ? 'profile' : 'global',
        resolvedName
      ),
      ...(record?.codeMieUrl ? { ownCodeMieUrl: record.codeMieUrl } : {}),
    };
  }

  /**
   * Analytics project of a proxy profile: the global branch of the identity rule,
   * applied to the profile's global record only. `own` gives its project, `unowned`
   * and `not-applicable` the shared (global workspace) project, `none` nothing.
   * A name missing from the global profiles gives nothing; the repo-local config is
   * never read, so a repo-only profile never sets an analytics project.
   * Throws when the global config exists but cannot be read or parsed: an unreadable
   * config is not a profile without a project, and the caller must not freeze a fallback for it.
   */
  static async analyticsProjectOf(profileName: string | undefined): Promise<string | undefined> {
    const name = profileName?.trim();
    if (!name) return undefined;
    const raw = await this.readGlobalConfigStrict();
    const globalMulti = raw !== undefined && isMultiProviderConfig(raw) ? raw : await this.loadMultiProviderConfig();
    const record = globalMulti.profiles?.[name];
    if (!record) return undefined;
    const state = this.classifyGlobalProfile(record);
    const project = this.globalProfileIdentity(record, state, pickIdentity(globalMulti.workspace)).codeMieProject;
    return project || undefined;
  }

  /** Whether the provider stores a CodeMie project per global profile (template property). */
  static carriesCodeMieProject(provider: string | undefined): boolean {
    if (!provider) return false;
    return ProviderRegistry.getProvider(provider.toLowerCase())?.customProperties?.carriesCodeMieProject === true;
  }

  /** Binding state of a stored global profile record. */
  private static classifyGlobalProfile(record: ProviderProfile): ProjectBindingState {
    if (!this.carriesCodeMieProject(record.provider)) return 'not-applicable';
    if (typeof record.codeMieProject === 'string' && record.codeMieProject.length > 0) return 'own';
    if (record.codeMieProject === null) return 'none';
    return 'unowned';
  }

  /** Identity a global profile resolves to for its state (URL falls back to shared, never the integration). */
  private static globalProfileIdentity(
    record: ProviderProfile,
    state: ProjectBindingState,
    shared: ResolvedIdentity
  ): ResolvedIdentity {
    switch (state) {
      case 'own':
        return {
          codeMieUrl: record.codeMieUrl ?? shared.codeMieUrl,
          codeMieProject: record.codeMieProject as string,
          codeMieIntegration: record.codeMieIntegration
        };
      case 'none':
        return {};
      case 'unowned':
        return {
          codeMieUrl: record.codeMieUrl ?? shared.codeMieUrl,
          codeMieProject: shared.codeMieProject,
          codeMieIntegration: shared.codeMieIntegration
        };
      default:
        return { ...shared };
    }
  }

  /** Whether the profile in use (explicit `profileName`, else the active one) is defined in the local config. */
  static async isLocalProfile(workingDir: string, profileName?: string): Promise<boolean> {
    const selected = await this.resolveProfileName(workingDir, profileName);
    const localName = await this.resolveLocalProfileName(workingDir, selected);
    if (selected && localName && selected !== localName) return false;
    return Object.keys(await this.loadLocalConfigProfile(workingDir, localName)).length > 0;
  }

  /**
   * Load full configuration including analytics
   * Returns the complete multi-provider config with analytics settings
   */
  static async loadFull(
    workingDir: string = process.cwd(),
    cliOverrides?: { name?: string }
  ): Promise<MultiProviderConfig> {
    const rawConfig = await this.loadJsonConfig(this.GLOBAL_CONFIG);

    if (isMultiProviderConfig(rawConfig)) {
      return rawConfig;
    }

    // Return default multi-provider structure if legacy
    return {
      version: 2,
      activeProfile: 'default',
      profiles: {
        default: await this.load(workingDir, cliOverrides)
      }
    };
  }

  /**
   * Load global config and extract active profile if multi-provider
   */
  static async loadGlobalConfigProfile(profileName?: string): Promise<Partial<CodeMieConfigOptions>> {
    const rawConfig = await this.loadJsonConfig(this.GLOBAL_CONFIG);

    // Check if multi-provider config
    if (isMultiProviderConfig(rawConfig)) {
      this.multiProviderCache = rawConfig;
      const profile = profileName || rawConfig.activeProfile;

      // Validate that active profile exists
      if (!profile) {
        throw new Error('No active profile set. Run: codemie setup');
      }

      if (!rawConfig.profiles[profile]) {
        if (profileName) {
          // Profile was specified from a local config and doesn't exist globally — local-only profile, skip global.
          return {};
        }
        const availableProfiles = Object.keys(rawConfig.profiles);
        if (availableProfiles.length === 0) {
          throw new Error('No profiles configured. Run: codemie setup');
        }
        throw new Error(
          `Profile "${profile}" not found. Available profiles: ${availableProfiles.join(', ')}`
        );
      }

      // Return profile with name included. The runtime config never carries a
      // `null` project: load() takes identity from resolveProfileIdentity().
      return toRuntimeProfile({ ...rawConfig.profiles[profile], name: profile });
    }

    // Legacy single-provider config
    if (isLegacyConfig(rawConfig)) {
      return { ...rawConfig, name: 'default' };
    }

    return {};
  }

  /**
   * Load local (project) config and extract active profile if multi-provider
   * Returns ONLY the fields defined in local config (for overlay on top of global)
   */
  static async loadLocalConfigProfile(
    workingDir: string,
    profileName?: string
  ): Promise<Partial<CodeMieConfigOptions>> {
    const rawConfig = await this.loadLocalJsonConfig(workingDir);

    // Check if multi-provider config
    if (isMultiProviderConfig(rawConfig)) {
      const profile = profileName || rawConfig.activeProfile;

      // If profile exists in local config, return it as an override
      if (profile && rawConfig.profiles[profile]) {
        return toRuntimeProfile({ ...rawConfig.profiles[profile], name: profile });
      }

      // Otherwise return empty (no local override)
      return {};
    }

    // Legacy single-provider config or partial config
    // Only apply when no specific profile was requested (or requesting 'default').
    // If the caller explicitly selected a named profile (e.g. --profile lite-codex),
    // the legacy local config is a different profile and must not contaminate it.
    if (isLegacyConfig(rawConfig)) {
      if (!profileName || profileName === 'default') {
        return { ...rawConfig, name: 'default' };
      }
      return {};
    }

    // Empty or invalid config
    return {};
  }

  /**
   * Resolve the effective profile name before loading profile data.
   *
   * Local configs can set activeProfile to a profile that exists only globally.
   * In that case, the global profile must be loaded as the base before local
   * overrides are applied.
   */
  private static async resolveProfileName(
    workingDir: string,
    explicitProfileName?: string
  ): Promise<string | undefined> {
    if (explicitProfileName) {
      return explicitProfileName;
    }

    const localConfig = await this.loadLocalJsonConfig(workingDir);

    if (isMultiProviderConfig(localConfig) && localConfig.activeProfile) {
      return localConfig.activeProfile;
    }

    return undefined;
  }

  /**
   * Decide which local profile should be overlaid on top of the selected global profile.
   *
   * Priority:
   * 1. A local profile whose name matches the selected global profile (explicit local override).
   * 2. The repository's local activeProfile, if it points to an existing local profile
   *    (team project defaults).
   * 3. The only local profile defined in the repository (team default when activeProfile
   *    references a global-only profile).
   * 4. The selected global profile name (backward compatibility for single-profile local configs).
   */
  private static async resolveLocalProfileName(
    workingDir: string,
    selectedProfileName?: string
  ): Promise<string | undefined> {
    const localConfig = await this.loadLocalJsonConfig(workingDir);

    if (!isMultiProviderConfig(localConfig)) {
      return selectedProfileName;
    }

    const localProfileNames = Object.keys(localConfig.profiles);

    // If the selected global profile has a local counterpart, use it.
    if (selectedProfileName && localConfig.profiles[selectedProfileName]) {
      return selectedProfileName;
    }

    // Otherwise apply the team's local active profile as the project overlay.
    if (localConfig.activeProfile && localConfig.profiles[localConfig.activeProfile]) {
      return localConfig.activeProfile;
    }

    // If the repository defines exactly one local profile, treat it as the team default
    // even when activeProfile references a global-only profile.
    if (localProfileNames.length === 1) {
      return localProfileNames[0];
    }

    // Fallback: keep the original 2-level lookup behavior.
    return selectedProfileName;
  }

  /**
   * Load configuration with validation (throws if required fields missing)
   */
  static async loadAndValidate(
    workingDir: string = process.cwd(),
    cliOverrides?: Partial<CodeMieConfigOptions>
  ): Promise<CodeMieConfigOptions> {
    const config = await this.load(workingDir, cliOverrides);
    this.validate(config);
    return config;
  }

  /**
   * Load configuration from environment variables
   */
  private static loadFromEnv(): Partial<CodeMieConfigOptions> {
    const env: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(ENV_LAYER)) {
      const value = field.read(field.vars.map((name) => process.env[name]));
      if (value !== undefined) env[key] = value;
    }
    return env as Partial<CodeMieConfigOptions>;
  }

  /**
   * Load JSON config file
   */
  /**
   * The global config file, parsed; undefined when it does not exist. Any other read error, or content that does not
   * parse, throws (unlike {@link loadJsonConfig}, which reads both as an empty config).
   */
  private static async readGlobalConfigStrict(): Promise<unknown> {
    let content: string;
    try {
      content = await fs.readFile(this.GLOBAL_CONFIG, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ConfigurationError(`Global config unreadable (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    try {
      return JSON.parse(content) as unknown;
    } catch {
      throw new ConfigurationError('Global config does not parse');
    }
  }

  private static async loadJsonConfig(filePath: string): Promise<Partial<CodeMieConfigOptions>> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(content);
    } catch {
      return {};
    }
  }

  /**
   * The project config as JSON. A version-2 file that names an active profile but has no
   * `profiles` key reads as if it had `"profiles": {}`, so it selects that profile.
   */
  private static async loadLocalJsonConfig(workingDir: string): Promise<Partial<CodeMieConfigOptions>> {
    const raw: unknown = await this.loadJsonConfig(path.join(workingDir, this.LOCAL_CONFIG));
    if (isPlainObject(raw) && raw.version === 2 && hasActiveProfile(raw.activeProfile) && raw.profiles == null) {
      return { ...raw, profiles: {} } as Partial<CodeMieConfigOptions>;
    }
    return raw as Partial<CodeMieConfigOptions>;
  }

  /**
   * Save configuration to global config file
   * Supports both legacy and multi-provider formats
   */
  static async saveGlobalConfig(config: Partial<CodeMieConfigOptions> | MultiProviderConfig): Promise<void> {
    await fs.mkdir(this.GLOBAL_CONFIG_DIR, { recursive: true });
    // Atomic (unique temp file + rename, existing mode kept, symlink target written)
    // and never over an existing file that does not parse: a load of such a file
    // yields an empty config, and writing it back would erase every profile.
    await writeJsonFileAtomic(this.GLOBAL_CONFIG, config, {
      refuseUnparsable: true,
      label: 'CodeMie global config'
    });
    // Clear cache
    this.multiProviderCache = null;
  }

  /**
   * Load multi-provider config (migrates from legacy if needed)
   */
  static async loadMultiProviderConfig(): Promise<MultiProviderConfig> {
    const rawConfig = await this.loadJsonConfig(this.GLOBAL_CONFIG);

    // Already multi-provider format
    if (isMultiProviderConfig(rawConfig)) {
      return rawConfig;
    }

    // Legacy format - migrate in-memory only; caller decides whether to persist
    if (isLegacyConfig(rawConfig)) {
      const defaultProfile: ProviderProfile = {
        name: 'default',
        ...rawConfig
      };

      return {
        version: 2,
        activeProfile: 'default',
        profiles: { default: defaultProfile }
      };
    }

    // Empty config - return empty multi-provider structure
    return {
      version: 2,
      activeProfile: 'default',
      profiles: {}
    };
  }

  static async loadLocalMultiProviderConfig(workingDir: string): Promise<MultiProviderConfig> {
    const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
    const rawConfig: unknown = await this.loadLocalJsonConfig(workingDir);

    switch (this.classifyLocalConfig(rawConfig)) {
      case 'complete':
        return rawConfig as MultiProviderConfig;
      case 'empty':
        return { version: 2, activeProfile: 'default', profiles: {} };
      case 'partial': {
        const raw = rawConfig as Record<string, unknown>;
        return {
          ...raw,
          version: 2,
          profiles: isPlainObject(raw.profiles) ? (raw.profiles as Record<string, ProviderProfile>) : {},
          activeProfile: hasActiveProfile(raw.activeProfile) ? raw.activeProfile : ''
        };
      }
      default:
        throw new ConfigurationError(`Unrecognized config format at ${localConfigPath}. Expected multi-provider (version 2) format.`);
    }
  }

  private static classifyLocalConfig(raw: unknown): LocalConfigKind {
    if (!isPlainObject(raw)) return 'unrecognised';
    if (Object.keys(raw).length === 0) return 'empty';
    if (isMultiProviderConfig(raw)) return 'complete';
    return raw.version === 2 ? 'partial' : 'unrecognised';
  }

  /**
   * Write multi-provider config to the local project config file at
   * <workingDir>/.codemie/codemie-cli.config.json.
   */
  static async saveLocalMultiProviderConfig(workingDir: string, config: MultiProviderConfig): Promise<void> {
    const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
    const onDisk: unknown = await this.loadJsonConfig(localConfigPath);
    const configDir = path.dirname(localConfigPath);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(localConfigPath, JSON.stringify(this.omitPlaceholderKeys(onDisk, config), null, 2), 'utf-8');
  }

  /**
   * Keeps a partial file partial: `profiles` / `activeProfile` that are still unset in
   * `config` are written as they are on disk, or left out when the file has none.
   */
  private static omitPlaceholderKeys(onDisk: unknown, config: MultiProviderConfig): Record<string, unknown> {
    const result: Record<string, unknown> = { ...config };
    if (this.classifyLocalConfig(onDisk) !== 'partial') return result;

    const disk = onDisk as Record<string, unknown>;
    const unsetKeys = [
      ...(hasProfiles(config.profiles) ? [] : ['profiles']),
      ...(hasActiveProfile(config.activeProfile) ? [] : ['activeProfile'])
    ];
    for (const key of unsetKeys) {
      if (key in disk) result[key] = disk[key];
      else delete result[key];
    }
    return result;
  }

  /**
   * Save multi-provider config
   */
  static async saveMultiProviderConfig(config: MultiProviderConfig): Promise<void> {
    await this.saveGlobalConfig(config);
  }

  static async saveUserEmail(email: string): Promise<void> {
    const config = await this.loadMultiProviderConfig();
    config.userEmail = email;
    await this.saveMultiProviderConfig(config);
  }

  /**
   * Workspace keys other than the CodeMie identity trio. saveProfile() routes only
   * these into the shared global workspace; identity stays on the profile.
   */
  private static readonly NON_IDENTITY_WORKSPACE_KEYS: (keyof WorkspaceConfig)[] = [
    'hooks',
    'plugins',
    'assistants',
    'skillsSearchUrl',
    'claudeAutocompactPct',
    'metrics'
  ];

  /**
   * Keys that belong to WorkspaceConfig (repo/tooling-context) rather than to a
   * ProviderProfile. Used to split a local profile's input into its profile half
   * and its workspace half — see splitProfileAndWorkspace().
   */
  private static readonly WORKSPACE_KEYS: (keyof WorkspaceConfig)[] = [
    ...IDENTITY_KEYS,
    ...ConfigLoader.NON_IDENTITY_WORKSPACE_KEYS
  ];

  /**
   * Partition a profile-shaped input into its provider-identity half and its
   * workspace half, so callers that persist a profile can route each half to
   * where it belongs (profiles[name] vs. the scope's workspace).
   */
  private static splitProfileAndWorkspace(
    input: Partial<CodeMieConfigOptions>,
    keys: (keyof WorkspaceConfig)[] = this.WORKSPACE_KEYS
  ): { profile: Partial<ProviderProfile>; workspace: Partial<WorkspaceConfig> } {
    const profile: Partial<ProviderProfile> = { ...(input as any) };
    const workspace: Partial<WorkspaceConfig> = {};

    for (const key of keys) {
      if ((input as any)[key] !== undefined) {
        (workspace as any)[key] = (input as any)[key];
        delete (profile as any)[key];
      }
    }

    return { profile, workspace };
  }

  /**
   * Add or update a profile
   */
  static async saveProfile(profileName: string, profile: ProviderProfile): Promise<void> {
    const config = await this.loadMultiProviderConfig();

    // Strip top-level-only fields that must not live inside a profile
    const { codemieSkills: _skills, codemieAssistants: _assistants, ...cleanProfile } = profile as any;

    // Identity stays on the profile (EPMCDME-15411); only tooling-context fields go
    // to the shared global workspace. The global workspace identity is no longer
    // written, and never deleted (legacy fallback for unowned profiles).
    const { profile: profileFields, workspace: workspaceFields } = this.splitProfileAndWorkspace(
      cleanProfile,
      this.NON_IDENTITY_WORKSPACE_KEYS
    );

    (profileFields as any).name = profileName;
    config.profiles[profileName] = this.withCarriedIdentity(
      profileFields as ProviderProfile,
      config.profiles[profileName]
    );

    if (Object.keys(this.removeUndefined(workspaceFields)).length > 0) {
      config.workspace = { ...config.workspace, ...workspaceFields };
    }
    // A config that holds per-profile identity always carries a `workspace` key:
    // migration 007 skips such configs, so a re-run (lost ledger) never strips
    // the profiles' own identity.
    config.workspace ??= {};

    // If this is the first profile, make it active
    if (Object.keys(config.profiles).length === 1) {
      config.activeProfile = profileName;
    }

    await this.saveMultiProviderConfig(config);
  }

  /**
   * Identity rules for a saved global profile. An explicit `key: undefined` counts as omitted.
   * - An update that supplies none of the trio keeps the stored values.
   * - `codeMieProject: null` stores "off CodeMie" and drops the URL and integration.
   * - A partial update on the same CodeMie origin (a setup step that was skipped or failed)
   *   keeps what it omits: the stored project, and the stored integration while the project is
   *   unchanged (an integration belongs to its project).
   * - An update that moves the profile to another origin replaces the whole trio.
   */
  private static withCarriedIdentity(update: ProviderProfile, existing?: ProviderProfile): ProviderProfile {
    const next: Record<string, unknown> = { ...update };
    for (const key of IDENTITY_KEYS) {
      if (next[key] === undefined) delete next[key];
    }
    const stored = (existing ?? {}) as Record<string, unknown>;
    const suppliesIdentity = IDENTITY_KEYS.some((key) => key in next);
    if (!suppliesIdentity) {
      for (const key of IDENTITY_KEYS) {
        if (stored[key] !== undefined) next[key] = stored[key];
      }
    } else if (next.codeMieProject !== null && this.sameCodeMieOrigin(next.codeMieUrl, stored.codeMieUrl)) {
      if (!('codeMieProject' in next) && typeof stored.codeMieProject === 'string') {
        next.codeMieProject = stored.codeMieProject;
      }
      if (!('codeMieIntegration' in next) && stored.codeMieIntegration !== undefined
        && next.codeMieProject === stored.codeMieProject) {
        next.codeMieIntegration = stored.codeMieIntegration;
      }
    }
    if (next.codeMieProject === null) {
      delete next.codeMieUrl;
      delete next.codeMieIntegration;
    }
    return next as ProviderProfile;
  }

  /** An update without a URL stays on the stored origin; two URLs match by origin. */
  private static sameCodeMieOrigin(updateUrl: unknown, storedUrl: unknown): boolean {
    if (typeof updateUrl !== 'string') return true;
    if (typeof storedUrl !== 'string') return false;
    try {
      return new URL(updateUrl).origin === new URL(storedUrl).origin;
    } catch {
      return false;
    }
  }

  /**
   * Field-level identity writer: sets only the identity trio of one global
   * profile. `null` keeps the profile off CodeMie. Does nothing (returns false)
   * when the profile no longer exists.
   */
  static async saveProfileIdentity(profileName: string, identity: StoredIdentity | null): Promise<boolean> {
    const config = await this.loadMultiProviderConfig();
    const record = config.profiles[profileName];
    if (!record) return false;
    for (const key of IDENTITY_KEYS) delete (record as Record<string, unknown>)[key];
    if (identity === null) {
      record.codeMieProject = null;
    } else {
      if (identity.codeMieUrl) record.codeMieUrl = identity.codeMieUrl;
      if (identity.codeMieProject !== undefined) record.codeMieProject = identity.codeMieProject;
      if (identity.codeMieIntegration) record.codeMieIntegration = identity.codeMieIntegration;
    }
    config.profiles[profileName] = this.withCarriedIdentity(record);
    config.workspace ??= {}; // see saveProfile(): keeps migration 007 from re-running over it
    await this.saveMultiProviderConfig(config);
    return true;
  }

  /**
   * Delete a profile
   * Works with local config if it exists, otherwise global
   */
  static async deleteProfile(profileName: string, workingDir: string = process.cwd()): Promise<void> {
    // Check if local config exists
    const hasLocal = await this.hasLocalConfig(workingDir);

    if (hasLocal) {
      // Delete from local config
      const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
      const config = await this.loadLocalJsonConfig(workingDir);

      if (isMultiProviderConfig(config)) {
        if (!config.profiles[profileName]) {
          throw new Error(`Profile "${profileName}" not found in local config`);
        }

        delete config.profiles[profileName];

        // If we deleted the active profile, switch to another one (if any exist)
        if (config.activeProfile === profileName) {
          const remainingProfiles = Object.keys(config.profiles);
          config.activeProfile = remainingProfiles.length > 0 ? remainingProfiles[0] : '';
        }

        await fs.writeFile(localConfigPath, JSON.stringify(config, null, 2), 'utf-8');
      } else {
        throw new Error('Local config is not in multi-provider format');
      }
    } else {
      // Delete from global config
      const config = await this.loadMultiProviderConfig();

      if (!config.profiles[profileName]) {
        throw new Error(`Profile "${profileName}" not found`);
      }

      delete config.profiles[profileName];

      // If we deleted the active profile, switch to another one (if any exist)
      if (config.activeProfile === profileName) {
        const remainingProfiles = Object.keys(config.profiles);
        config.activeProfile = remainingProfiles.length > 0 ? remainingProfiles[0] : '';
      }

      await this.saveMultiProviderConfig(config);
    }
  }

  /**
   * Switch active profile
   * Sets the active profile in local config if it exists, otherwise in global config
   * The profile can be from either local or global - just sets the activeProfile reference
   */
  static async switchProfile(profileName: string, workingDir: string = process.cwd()): Promise<void> {
    // Verify the profile exists (check both local and global)
    const profiles = await this.listProfiles(workingDir);
    const profileExists = profiles.some(p => p.name === profileName);

    if (!profileExists) {
      const availableProfiles = profiles.map(p => p.name).join(', ');
      throw new Error(
        `Profile "${profileName}" not found. Available profiles: ${availableProfiles}`
      );
    }

    // Check if local config exists
    const hasLocal = await this.hasLocalConfig(workingDir);

    if (hasLocal) {
      // Update activeProfile in local config
      const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
      const config = await this.loadLocalJsonConfig(workingDir);

      if (isMultiProviderConfig(config)) {
        config.activeProfile = profileName;
        await fs.writeFile(localConfigPath, JSON.stringify(config, null, 2), 'utf-8');
      } else {
        // Create proper multi-provider structure if needed
        const newConfig: MultiProviderConfig = {
          version: 2,
          activeProfile: profileName,
          profiles: {}
        };
        await fs.writeFile(localConfigPath, JSON.stringify(newConfig, null, 2), 'utf-8');
      }
    } else {
      // Update activeProfile in global config
      const config = await this.loadMultiProviderConfig();
      config.activeProfile = profileName;
      await this.saveMultiProviderConfig(config);
    }
  }

  /**
   * Switch the active profile's active model in place.
   *
   * Unlike switchProfile (which repoints activeProfile at a different
   * profile), this patches the currently active profile's own `model` field
   * (and, when tierOverrides is given, the three Claude tier fields) without
   * touching the model lists, `reasoningEffort`, credentials, or workspace.
   * With `agent` on a per-agent profile it patches that agent's active model,
   * and the top-level `model` only when that agent is the first one. Writes
   * to whichever scope (local/global) the active profile's definition
   * actually lives in.
   */
  static async switchActiveProfileModel(
    modelId: string,
    workingDir: string = process.cwd(),
    tierOverrides?: { haikuModel?: string; sonnetModel?: string; opusModel?: string },
    agent?: string
  ): Promise<{ profileName: string }> {
    const activeProfileName = await this.getActiveProfileName(workingDir);
    if (!activeProfileName) {
      throw new Error('No active profile found. Run: codemie setup');
    }

    const applyMutation = (profile: ProviderProfile): void => {
      const agentSet = agent ? resolveAgentModelSet(profile, agent) : undefined;
      if (agentSet) {
        // A model outside the agent's list becomes its only model.
        if (!agentSet.models.includes(modelId)) {
          agentSet.models = [modelId];
          delete agentSet.confirmedModels;
        }
        agentSet.activeModel = modelId;
        // The top-level model mirrors the first agent's active model.
        if (Object.values(profile.agentModels ?? {})[0] === agentSet) {
          profile.model = modelId;
        }
      } else {
        profile.model = modelId;
      }
      if (tierOverrides) {
        profile.haikuModel = tierOverrides.haikuModel;
        profile.sonnetModel = tierOverrides.sonnetModel;
        profile.opusModel = tierOverrides.opusModel;
      }
    };

    const hasLocal = await this.hasLocalConfig(workingDir);

    if (hasLocal) {
      const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
      const config = await this.loadJsonConfig(localConfigPath);

      // An agent switch belongs to the scope that owns `agentModels`: a local copy without the
      // map leaves the global one in effect (load() overlays local onto global).
      const localProfile = isMultiProviderConfig(config) ? config.profiles[activeProfileName] : undefined;
      if (localProfile && !(agent && !localProfile.agentModels)) {
        applyMutation(localProfile);
        await fs.writeFile(localConfigPath, JSON.stringify(config, null, 2), 'utf-8');
        return { profileName: activeProfileName };
      }
    }

    // Falls back to global when there's no local config, or the active
    // profile's definition does not live in the local config.
    const globalConfig = await this.loadMultiProviderConfig();
    if (!globalConfig.profiles[activeProfileName]) {
      throw new Error(`Active profile "${activeProfileName}" not found.`);
    }
    applyMutation(globalConfig.profiles[activeProfileName]);
    await this.saveMultiProviderConfig(globalConfig);
    return { profileName: activeProfileName };
  }

  /**
   * List all profiles
   * Returns profiles from both local (if exists) and global configs
   */
  static async listProfiles(workingDir: string = process.cwd()): Promise<{ name: string; active: boolean; profile: ProviderProfile; source: 'local' | 'global' }[]> {
    const profiles: { name: string; active: boolean; profile: ProviderProfile; source: 'local' | 'global' }[] = [];

    // Load global config first
    const globalConfig = await this.loadMultiProviderConfig();
    const globalActiveProfile = globalConfig.activeProfile;

    // Add global profiles
    Object.entries(globalConfig.profiles).forEach(([name, profile]) => {
      profiles.push({
        name,
        active: false, // Will set active state later
        profile,
        source: 'global'
      });
    });

    // Check if local config exists
    const hasLocal = await this.hasLocalConfig(workingDir);
    let localActiveProfile: string | null = null;

    if (hasLocal) {
      const localConfig = await this.loadLocalJsonConfig(workingDir);

      if (isMultiProviderConfig(localConfig)) {
        localActiveProfile = localConfig.activeProfile;

        // Add/override with local profiles
        Object.entries(localConfig.profiles).forEach(([name, profile]) => {
          // Check if profile already exists from global
          const existingIndex = profiles.findIndex(p => p.name === name);

          if (existingIndex >= 0) {
            // Override global profile with local
            profiles[existingIndex] = {
              name,
              active: false,
              profile: profile as ProviderProfile,
              source: 'local'
            };
          } else {
            // Add new local-only profile
            profiles.push({
              name,
              active: false,
              profile: profile as ProviderProfile,
              source: 'local'
            });
          }
        });
      }
    }

    // Determine active profile
    // Priority: local activeProfile > global activeProfile
    const activeProfileName = localActiveProfile || globalActiveProfile;

    // Set active flag
    profiles.forEach(p => {
      p.active = p.name === activeProfileName;
    });

    return profiles;
  }

  /**
   * Get a specific profile
   * Checks local config first, then falls back to global
   */
  /**
   * The profile `codemie models switch` acts on: what getProfile returns, with `agentModels` taken
   * from the global profile of the same name when the local copy has none. load() overlays local
   * onto global, so that global map is the one launches use.
   */
  static async getProfileForModelSwitch(profileName: string, workingDir: string = process.cwd()): Promise<ProviderProfile | null> {
    const profile = await this.getProfile(profileName, workingDir);
    if (!profile || profile.agentModels) return profile;
    const globalProfile = (await this.loadMultiProviderConfig()).profiles[profileName];
    return globalProfile?.agentModels ? { ...profile, agentModels: globalProfile.agentModels } : profile;
  }

  static async getProfile(profileName: string, workingDir: string = process.cwd()): Promise<ProviderProfile | null> {
    // Check local config first
    const hasLocal = await this.hasLocalConfig(workingDir);

    if (hasLocal) {
      const localConfig = await this.loadLocalJsonConfig(workingDir);

      if (isMultiProviderConfig(localConfig) && localConfig.profiles[profileName]) {
        return localConfig.profiles[profileName] as ProviderProfile;
      }
    }

    // Fall back to global config
    const config = await this.loadMultiProviderConfig();
    return config.profiles[profileName] || null;
  }

  /**
   * Set fields on an existing profile in place, in the config that defines it: the local
   * config when it is complete (has `activeProfile` and `profiles`) and has a profile by that
   * name (the one {@link getProfile} reads first), else the global one. A field set to `undefined` is removed. Unlike {@link saveProfile}, this
   * touches only the given fields, so identity and workspace keys stay as they are.
   */
  static async updateProfile(
    profileName: string,
    fields: Partial<ProviderProfile>,
    workingDir: string = process.cwd()
  ): Promise<void> {
    const apply = (profile: ProviderProfile): void => {
      const record = profile as Record<string, unknown>;
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete record[key];
        else record[key] = value;
      }
    };

    const rawLocal: unknown = await this.loadLocalJsonConfig(workingDir);
    if (this.classifyLocalConfig(rawLocal) === 'complete') {
      const localConfig = rawLocal as MultiProviderConfig;
      const localProfile = localConfig.profiles[profileName];
      if (localProfile) {
        apply(localProfile);
        await this.saveLocalMultiProviderConfig(workingDir, localConfig);
        return;
      }
    }

    const config = await this.loadMultiProviderConfig();
    const profile = config.profiles[profileName];
    if (!profile) {
      throw new ConfigurationError(`Profile "${profileName}" not found`);
    }
    apply(profile);
    await this.saveMultiProviderConfig(config);
  }

  /**
   * Rename a profile
   */
  static async renameProfile(oldName: string, newName: string): Promise<void> {
    const config = await this.loadMultiProviderConfig();

    if (!config.profiles[oldName]) {
      throw new Error(`Profile "${oldName}" not found`);
    }

    if (config.profiles[newName]) {
      throw new Error(`Profile "${newName}" already exists`);
    }

    // Copy profile with new name
    const profile = { ...config.profiles[oldName], name: newName };
    config.profiles[newName] = profile;
    delete config.profiles[oldName];

    // Update active profile if needed
    if (config.activeProfile === oldName) {
      config.activeProfile = newName;
    }

    await this.saveMultiProviderConfig(config);
  }

  /**
   * Get active profile name
   * Checks local config first, then global
   */
  static async getActiveProfileName(workingDir: string = process.cwd()): Promise<string | null> {
    // Check if local config exists
    const hasLocal = await this.hasLocalConfig(workingDir);

    if (hasLocal) {
      const config = await this.loadLocalJsonConfig(workingDir);

      if (isMultiProviderConfig(config)) {
        return config.activeProfile || null;
      }
    }

    // Fallback to global config
    const config = await this.loadMultiProviderConfig();
    return config.activeProfile || null;
  }

  /**
   * Save configuration to project config file
   */
  static async saveProjectConfig(
    workingDir: string,
    config: Partial<CodeMieConfigOptions>
  ): Promise<void> {
    const configDir = path.join(workingDir, '.codemie');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'config.json'),
      JSON.stringify(config, null, 2),
      'utf-8'
    );
  }

  /**
   * Initialize project config with optional overrides
   * Creates .codemie/ directory and initial multi-provider config file
   */
  static async initProjectConfig(
    workingDir: string,
    overrides?: {
      profileName?: string;
      codeMieProject?: string;
      codeMieIntegration?: CodeMieIntegrationInfo;
      [key: string]: any;
    }
  ): Promise<void> {
    const configDir = path.join(workingDir, '.codemie');
    await fs.mkdir(configDir, { recursive: true });

    // Create multi-provider config structure
    const profileName = overrides?.profileName || 'default';
    const rawOverrides: Partial<CodeMieConfigOptions> = {};

    // Collect all overrides (excluding the meta-only profileName key)
    for (const [key, value] of Object.entries(overrides || {})) {
      if (key !== 'profileName' && value !== undefined) {
        (rawOverrides as any)[key] = value;
      }
    }

    const { profile, workspace } = this.splitProfileAndWorkspace(rawOverrides);

    const config: MultiProviderConfig = {
      version: 2,
      activeProfile: profileName,
      profiles: {
        [profileName]: profile as any
      },
      ...(Object.keys(this.removeUndefined(workspace)).length > 0 ? { workspace } : {})
    };

    const configPath = path.join(configDir, 'codemie-cli.config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(config, null, 2),
      'utf-8'
    );
  }

  static async saveAssistantsToProjectConfig(
    workingDir: string,
    scope: StorageScope,
    assistants: CodemieAssistant[]
  ): Promise<void> {
    const config = await this.loadConfigByScope(scope, workingDir);
    config.codemieAssistants = assistants;
    await this.saveConfigByScope(scope, workingDir, config);
  }

  static async loadSkillsByScope(
    scope: StorageScope,
    workingDir: string,
    // Skills are stored at the top-level MultiProviderConfig, not per-profile.
    // This parameter exists only for call-site compatibility and is intentionally ignored.
    _profileName?: string
  ): Promise<CodemieSkill[]> {
    const config = await this.loadConfigByScope(scope, workingDir);
    const skills = config.codemieSkills ?? [];

    const skillsDir = scope === StorageScope.GLOBAL
      ? path.join(os.homedir(), '.claude', 'skills')
      : path.join(workingDir, '.claude', 'skills');

    const verified = await Promise.all(skills.map(async (skill) => {
      try {
        await fs.access(path.join(skillsDir, skill.slug, 'SKILL.md'));
        return skill;
      } catch {
        return null;
      }
    }));

    return verified.filter((s): s is CodemieSkill => s !== null);
  }

  static async loadAssistantsByScope(
    scope: StorageScope,
    workingDir: string,
    // Assistants are stored at the top-level MultiProviderConfig, not per-profile.
    // This parameter exists only for call-site compatibility and is intentionally ignored.
    _profileName?: string
  ): Promise<CodemieAssistant[]> {
    const config = await this.loadConfigByScope(scope, workingDir);
    const assistants = config.codemieAssistants ?? [];
    const baseDir = scope === StorageScope.GLOBAL ? os.homedir() : workingDir;

    // One fs.access per assistant — acceptable for small lists (<20) but may add
    // measurable latency on agent startup if the list grows large.
    const verified = await Promise.all(assistants.map(async (assistant) => {
      try {
        const isSkill = assistant.registrationMode === 'skill';
        const filePath = isSkill
          ? path.join(baseDir, '.claude', 'skills', assistant.slug, 'SKILL.md')
          : path.join(baseDir, '.claude', 'agents', `${assistant.slug}.md`);
        await fs.access(filePath);
        return assistant;
      } catch {
        return null;
      }
    }));

    return verified.filter((a): a is CodemieAssistant => a !== null);
  }

  static async saveSkillsToProjectConfig(
    workingDir: string,
    scope: StorageScope,
    skills: CodemieSkill[]
  ): Promise<void> {
    const config = await this.loadConfigByScope(scope, workingDir);
    config.codemieSkills = skills;
    await this.saveConfigByScope(scope, workingDir, config);
  }

  /**
   * Delete global config file
   */
  static async deleteGlobalConfig(): Promise<void> {
    try {
      await fs.unlink(this.GLOBAL_CONFIG);
    } catch (error: any) {
      // Ignore if file doesn't exist
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /**
   * Delete project config file
   */
  static async deleteProjectConfig(workingDir: string): Promise<void> {
    try {
      const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
      await fs.unlink(localConfigPath);
    } catch (error: any) {
      // Ignore if file doesn't exist
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /**
   * Check if global config exists and is not empty
   */
  static async hasGlobalConfig(): Promise<boolean> {
    try {
      await fs.access(this.GLOBAL_CONFIG);
      const config = await this.loadJsonConfig(this.GLOBAL_CONFIG);
      // Check if config has any actual values (not just an empty object)
      return Object.keys(config).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Check if project config exists
   */
  static async hasProjectConfig(workingDir: string = process.cwd()): Promise<boolean> {
    try {
      const localConfigPath = path.join(workingDir, this.LOCAL_CONFIG);
      await fs.access(localConfigPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check if local config exists (alias for hasProjectConfig)
   */
  static async hasLocalConfig(workingDir: string = process.cwd()): Promise<boolean> {
    return this.hasProjectConfig(workingDir);
  }

  /**
   * Remove undefined values from object
   */
  private static removeUndefined(obj: any): any {
    if (obj == null) return {};
    return Object.fromEntries(
      Object.entries(obj).filter(([_, v]) => v !== undefined)
    );
  }

  /**
   * Validate required configuration
   */
  private static validate(config: CodeMieConfigOptions): void {
    if (!config.baseUrl) {
      throw new Error(
        'CODEMIE_BASE_URL is required. Run: codemie setup'
      );
    }
    if (!config.apiKey) {
      throw new Error(
        'CODEMIE_API_KEY is required. Run: codemie setup'
      );
    }
    if (!config.model) {
      throw new Error(
        'CODEMIE_MODEL is required. Run: codemie setup'
      );
    }

    // Validate hooks configuration if present
    if (config.hooks) {
      this.validateHooksConfiguration(config.hooks);
    }
  }

  /**
   * Validate hooks configuration structure
   * Ensures hooks follow the correct schema and don't contain invalid patterns
   */
  private static validateHooksConfiguration(hooks: any): void {
    if (!hooks || typeof hooks !== 'object') {
      throw new Error('Invalid hooks configuration: must be an object');
    }

    const validEventNames = [
      'PreToolUse',
      'PostToolUse',
      'UserPromptSubmit',
      'Stop',
      'SubagentStop',
      'SessionStart',
      'SessionEnd',
    ];

    for (const [eventName, matchers] of Object.entries(hooks)) {
      // Validate event name
      if (!validEventNames.includes(eventName)) {
        throw new Error(
          `Invalid hook event: "${eventName}". Valid events: ${validEventNames.join(', ')}`
        );
      }

      // Validate matchers array
      if (!Array.isArray(matchers)) {
        throw new Error(
          `Invalid hooks configuration: ${eventName} must be an array of matchers`
        );
      }

      // Validate each matcher
      for (const matcher of matchers as any[]) {
        if (!matcher || typeof matcher !== 'object') {
          throw new Error(
            `Invalid hook matcher in ${eventName}: must be an object`
          );
        }

        // Validate matcher pattern (optional for some events)
        if (matcher.matcher !== undefined && typeof matcher.matcher !== 'string') {
          throw new Error(
            `Invalid hook matcher pattern in ${eventName}: must be a string`
          );
        }

        // Validate hooks array
        if (!Array.isArray(matcher.hooks)) {
          throw new Error(
            `Invalid hook matcher in ${eventName}: hooks must be an array`
          );
        }

        // Validate each hook
        for (const hook of matcher.hooks as any[]) {
          if (!hook || typeof hook !== 'object') {
            throw new Error(
              `Invalid hook in ${eventName}: must be an object`
            );
          }

          // Validate hook type
          if (!hook.type) {
            throw new Error(
              `Invalid hook in ${eventName}: missing required field "type"`
            );
          }

          if (hook.type !== 'command' && hook.type !== 'prompt') {
            throw new Error(
              `Invalid hook type in ${eventName}: "${hook.type}". Must be "command" or "prompt"`
            );
          }

          // Validate command hooks
          if (hook.type === 'command' && !hook.command) {
            throw new Error(
              `Invalid command hook in ${eventName}: missing required field "command"`
            );
          }

          // Validate prompt hooks
          if (hook.type === 'prompt' && !hook.prompt) {
            throw new Error(
              `Invalid prompt hook in ${eventName}: missing required field "prompt"`
            );
          }

          // Validate timeout if present
          if (hook.timeout !== undefined) {
            if (typeof hook.timeout !== 'number' || hook.timeout <= 0) {
              throw new Error(
                `Invalid hook timeout in ${eventName}: must be a positive number`
              );
            }
          }
        }
      }
    }
  }

  /**
   * Load configuration with source tracking
   * Returns full config with source information for each field
   */
  static async loadWithSources(
    workingDir: string = process.cwd(),
    cliOverrides?: Partial<CodeMieConfigOptions>,
    envDir: string = workingDir
  ): Promise<ConfigWithSources> {
    const hasLocalConfig = await this.hasProjectConfig(workingDir);
    const { config, sources } = await this.resolveLayered(workingDir, cliOverrides, envDir);
    return { config, hasLocalConfig, sources };
  }

  /**
   * Show configuration with source attribution
   */
  static async showWithSources(workingDir: string = process.cwd(), envDir: string = workingDir): Promise<void> {
    const { sources, hasLocalConfig } = await this.loadWithSources(workingDir, undefined, envDir);

    console.log(chalk.bold('\nConfiguration Sources:\n'));

    // Show config location
    if (hasLocalConfig) {
      console.log(chalk.yellow(`  Using local config: ${path.join(workingDir, this.LOCAL_CONFIG)}\n`));
    } else {
      console.log(chalk.cyan(`  Using global config: ${this.GLOBAL_CONFIG}\n`));
    }

    // The project's binding state, as the banner and `codemie profile` show it (spec AC8).
    const { state } = await this.resolveProfileIdentity(workingDir);
    const projectNote = state === 'unowned' ? ` ${chalk.yellow(`[${bindingLabel(state)}]`)}` : '';

    const sortedKeys = Object.keys(sources).sort();
    if (state === 'none' && !sortedKeys.includes('codeMieProject')) {
      sortedKeys.push('codeMieProject');
      sortedKeys.sort();
    }
    for (const key of sortedKeys) {
      if (key === 'codeMieProject' && state === 'none') {
        console.log(`  ${chalk.cyan(key)}: ${bindingLabel(state)} ${this.getSourceColor('profile')('(profile)')}`);
        continue;
      }
      const { value, source } = sources[key];
      const displayValue = this.maskSensitive(key, value);
      const sourceColor = this.getSourceColor(source);
      const sourceLabel = sourceColor(`(${source === 'dotenv' ? '.env' : source})`);
      const note = key === 'codeMieProject' ? projectNote : '';
      console.log(`  ${chalk.cyan(key)}: ${displayValue} ${sourceLabel}${note}`);
    }

    console.log(chalk.white('\nPriority: cli > env > project > profile > global > default\n'));
  }

  /**
   * Mask sensitive values
   */
  private static maskSensitive(key: string, value: any): string {
    const keyLower = key.toLowerCase();

    // Handle sensitive values
    if (keyLower.includes('key') || keyLower.includes('token') || keyLower.includes('password')) {
      const valueStr = String(value);
      if (valueStr.length <= 8) {
        return '***';
      }
      const start = valueStr.substring(0, 8);
      const end = valueStr.substring(valueStr.length - 4);
      return `${start}***${end}`;
    }

    // Handle arrays
    if (Array.isArray(value)) {
      return value.join(', ');
    }

    // Handle objects (like analytics, profiles)
    if (typeof value === 'object' && value !== null) {
      // Recursively mask sensitive values in nested objects
      const masked = this.maskNestedSensitive(value);
      return JSON.stringify(masked, null, 2);
    }

    return String(value);
  }

  /**
   * Recursively mask sensitive values in nested objects
   */
  private static maskNestedSensitive(obj: any): any {
    if (Array.isArray(obj)) {
      return obj.map(item => this.maskNestedSensitive(item));
    }

    if (typeof obj === 'object' && obj !== null) {
      const result: any = {};
      for (const [key, value] of Object.entries(obj)) {
        const keyLower = key.toLowerCase();
        if (keyLower.includes('key') || keyLower.includes('token') || keyLower.includes('password')) {
          const valueStr = String(value);
          if (valueStr.length <= 8) {
            result[key] = '***';
          } else {
            const start = valueStr.substring(0, 8);
            const end = valueStr.substring(valueStr.length - 4);
            result[key] = `${start}***${end}`;
          }
        } else if (typeof value === 'object' && value !== null) {
          result[key] = this.maskNestedSensitive(value);
        } else {
          result[key] = value;
        }
      }
      return result;
    }

    return obj;
  }

  /**
   * Get color for source
   */
  private static getSourceColor(source: string): (text: string) => string {
    const colors: Record<string, (text: string) => string> = {
      default: chalk.white,
      global: chalk.cyan,
      project: chalk.yellow,
      profile: chalk.blue,
      env: chalk.green,
      dotenv: chalk.greenBright,
      cli: chalk.magenta
    };
    return colors[source] || chalk.white;
  }

  /**
   * Get environment variable overrides
   */
  static getEnvOverrides(): Partial<CodeMieConfigOptions> {
    return this.removeUndefined(this.loadFromEnv());
  }

  /**
   * Export generic CODEMIE_* environment variables
   *
   * Agents are responsible for transforming CODEMIE_* vars to their own format
   * (e.g., ANTHROPIC_*, OPENAI_*, GEMINI_*) in their lifecycle.beforeRun hooks.
   */
  static exportProviderEnvVars(config: CodeMieConfigOptions): Record<string, string> {
    const env: Record<string, string> = {};

    // Get provider template for auth check and env export
    const providerName = (config.provider || 'openai').toLowerCase();
    const providerTemplate = ProviderRegistry.getProvider(providerName);

    // Set generic CODEMIE_* vars (used by all agents)
    if (config.provider) env.CODEMIE_PROVIDER = config.provider;
    if (config.baseUrl) env.CODEMIE_BASE_URL = config.baseUrl;

    // Set CODEMIE_API_KEY with appropriate default for providers without auth
    const apiKeyValue = config.apiKey || (providerTemplate?.requiresAuth === false ? 'not-required' : '');
    env.CODEMIE_API_KEY = apiKeyValue;

    if (config.model) env.CODEMIE_MODEL = config.model;
    // An agent's own list (per-agent profile) is exported even with one model: the user chose
    // exactly those models for it. A legacy profile, or an agent the profile does not configure,
    // keeps the full catalog. Always emitted (empty when absent) so a value inherited from a
    // parent codemie session cannot narrow this agent's menu (same reason as the tiers below).
    const hasAgentList = Object.keys(config.agentModels ?? {}).length > 0;
    env.CODEMIE_PROFILE_MODELS = hasAgentList ? resolveProfileModels(config).join(',') : '';
    if (config.reasoningEffort) env.CODEMIE_REASONING_EFFORT = config.reasoningEffort;
    // Always emit tier model vars — even when absent — so stale shell values are
    // overridden during env merge in BaseAgentAdapter (EPMCDME-12779).
    // Empty string is falsy, so transformEnvVars() correctly skips absent tiers.
    env.CODEMIE_HAIKU_MODEL = config.haikuModel ?? '';
    env.CODEMIE_SONNET_MODEL = config.sonnetModel ?? '';
    env.CODEMIE_OPUS_MODEL = config.opusModel ?? '';
    if (config.timeout) env.CODEMIE_TIMEOUT = String(config.timeout);
    if (config.debug) env.CODEMIE_DEBUG = String(config.debug);

    // Always export CODEMIE_AUTH_METHOD so that a stale 'jwt' value written to
    // process.env by a previous JWT-authenticated session cannot bleed into the
    // current session and trigger proxy usage for non-JWT providers.
    // Falls back to '' (no auth method) when the provider doesn't set one.
    env.CODEMIE_AUTH_METHOD = config.authMethod ?? '';

    // Provider-specific environment variables (pluggable)
    // Each provider defines its own exportEnvVars function
    if (providerTemplate?.exportEnvVars) {
      const providerEnv = providerTemplate.exportEnvVars(config);
      Object.assign(env, providerEnv);
    }

    return env;
  }
}

// ============================================================================
// Installation ID Management
// ============================================================================

import { randomUUID } from 'node:crypto';

const INSTALLATION_ID_PATH = getCodemiePath('installation-id');

/**
 * Get or create installation ID
 * Returns a persistent UUID that uniquely identifies this CodeMie installation; a new one is made and written only
 * when the file does not exist, any other read failure is thrown and nothing is written.
 */
export async function getInstallationId(): Promise<string> {
  try {
    const { readFile } = await import('node:fs/promises');
    const id = await readFile(INSTALLATION_ID_PATH, 'utf-8');
    return id.trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const id = randomUUID();

    // Save for future use (directory already exists via getCodemiePath)
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(getCodemieHome(), { recursive: true });
    await writeFile(INSTALLATION_ID_PATH, id, 'utf-8');

    return id;
  }
}

/**
 * Load registered CodeMie assistants from configuration
 * @returns Array of registered assistants, or empty array if none configured
 */
export async function loadRegisteredAssistants(): Promise<CodemieAssistant[]> {
  try {
    const workingDir = process.cwd();
    const [globalAssistants, localAssistants] = await Promise.all([
      ConfigLoader.loadAssistantsByScope(StorageScope.GLOBAL, workingDir).catch(() => [] as CodemieAssistant[]),
      ConfigLoader.loadAssistantsByScope(StorageScope.LOCAL, workingDir).catch(() => [] as CodemieAssistant[]),
    ]);
    const seen = new Set<string>();
    return [...localAssistants, ...globalAssistants].filter(a => {
      if (seen.has(a.id)) return false;
      seen.add(a.id);
      return true;
    });
  } catch {
    return [];
  }
}
