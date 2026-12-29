import type { AgentConfig, AgentMetadata, HookTransformer, ResumeOwnershipInput, ResumeOwnershipResult } from '../../core/types.js';
import { flagValue, hasFlagBeforeSeparator } from '../../core/flag-transform.js';
import { BaseAgentAdapter } from '../../core/BaseAgentAdapter.js';
import type { SessionAdapter } from '../../core/session/BaseSessionAdapter.js';
import type { BaseExtensionInstaller } from '../../core/extension/BaseExtensionInstaller.js';
import { rm } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { AgySessionAdapter } from './agy.session-adapter.js';
import { AgyExtensionInstaller } from './agy.extension-installer.js';
import { AgyHookTransformer } from './agy.hook-transformer.js';
import { resolveAgyGatewayModels } from './agy.models.js';
import { installNativeAgent } from '../../../utils/native-installer.js';
import { AgentInstallationError, AgentUninstallationError, createErrorContext, getErrorMessage } from '../../../utils/errors.js';
import { isValidSemanticVersion } from '../../../utils/version-utils.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { commandExists, exec, getCommandPath } from '../../../utils/processes.js';
// Tests mock processes.js only, so VERSION_PROBE_OPTIONS stays real by living in exec.js.
import { VERSION_PROBE_OPTIONS } from '../../../utils/exec.js';
import { resolveHomeDir } from '../../../utils/paths.js';

/**
 * Supported Antigravity CLI version
 * Latest version tested and verified with CodeMie backend
 *
 * **UPDATE THIS WHEN BUMPING AGY VERSION**
 */
const AGY_SUPPORTED_VERSION = '1.5.24';

/**
 * Minimum supported Antigravity CLI version — the only hard gate; below it the
 * agent refuses to launch.
 *
 * Rule: the previously recommended version. When bumping
 * AGY_SUPPORTED_VERSION, move its old value down to here.
 *
 * **UPDATE THIS WHEN BUMPING AGY VERSION**
 */
const AGY_MINIMUM_SUPPORTED_VERSION = '1.5.24';

const AGY_CLI_COMMAND = 'agy';
/** agy's own updater: `agy update`. */
const AGY_UPDATE_SUBCOMMAND = 'update';
const AGY_INSTALL_TIMEOUT_MS = 300000;

/** The installers take no version argument: they always install the latest build. */
const AGY_INSTALLER_URLS = {
  macOS: 'https://antigravity.google/cli/install.sh',
  linux: 'https://antigravity.google/cli/install.sh',
  windows: 'https://antigravity.google/cli/install.ps1',
};

/** Install channels that mean "the latest build": the only build the agy installer offers. */
const LATEST_INSTALL_CHANNELS = ['latest', 'stable', 'npm'];

/** The channel that asks for the supported version: a pin, which the installer cannot honour. */
const SUPPORTED_INSTALL_CHANNEL = 'supported';

/** The agent names of agy's session records: the CLI and its ACP variant (agy-acp.plugin.ts). */
const AGY_AGENT_NAMES = new Set(['agy', 'agy-acp']);

function isAgyAgentName(agentName: string | undefined): boolean {
  return agentName !== undefined && AGY_AGENT_NAMES.has(agentName);
}

/** agy subcommands; they do not take the global --model flag. */
const AGY_SUBCOMMANDS = [
  'acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install', 'mcp',
  'mic-serve', 'models', 'plugin', 'plugins', 'remote-control', 'update', 'usage',
];

/** Where agy's installer puts the binary: ~/.local/bin/agy, or %LOCALAPPDATA%\agy\bin\agy.exe on Windows. */
export function getAgyNativeBinaryPath(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agy', 'bin', 'agy.exe');
  }
  return resolveHomeDir(join('.local', 'bin', AGY_CLI_COMMAND));
}

/** The first semantic version in `agy --version` output (e.g. `1.5.24`). */
export function parseAgyVersion(output: string): string | null {
  return output.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
}

/** agy appends `/v1` to the gateway URL itself, so the base URL must not end with it. */
export function normalizeGatewayUrl(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * Points agy's enterprise gateway mode at the CodeMie endpoint (proxy, LiteLLM or
 * bearer-auth) with the OpenAI wire protocol. No-op unless a CodeMie provider set
 * the gateway URL, so agy otherwise keeps its own sign-in.
 */
export async function configureAgyGateway(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (!env.AGY_LLM_GATEWAY_URL) {
    return env;
  }

  env.AGY_LLM_GATEWAY_URL = normalizeGatewayUrl(env.AGY_LLM_GATEWAY_URL);
  env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai';

  const models = await resolveAgyGatewayModels(env);
  if (models.length > 0) {
    env.AGY_LLM_GATEWAY_MODELS = models.join(',');
  }
  return env;
}

function hasModelArg(args: string[]): boolean {
  return args.some((arg) => arg === '--model' || arg.startsWith('--model='));
}

/**
 * Passes the profile model as `--model`, so a `model` saved in agy's own settings
 * cannot override it. Subcommands are left alone.
 */
export function withProfileModel(args: string[], config: AgentConfig): string[] {
  if (!config.model || AGY_SUBCOMMANDS.includes(args[0]) || hasModelArg(args)) {
    return args;
  }
  return ['--model', config.model, ...args];
}

function assertInstallableVersion(agentName: string, version: string | undefined): void {
  if (version === undefined || LATEST_INSTALL_CHANNELS.includes(version)) {
    return;
  }
  if (version === SUPPORTED_INSTALL_CHANNEL || isValidSemanticVersion(version)) {
    throw new AgentInstallationError(
      agentName,
      `Version '${version}' cannot be pinned: the Antigravity CLI installer always installs the latest version, ` +
        'and agy updates itself (agy update). Install without a version.',
    );
  }
  throw new AgentInstallationError(
    agentName,
    `Invalid version format: '${version}'. Expected 'latest', 'stable', or 'npm'.`,
  );
}

export const AgyPluginMetadata: AgentMetadata = {
  name: 'agy',
  displayName: 'Antigravity CLI',
  description: 'Google Antigravity CLI (agy) - AI coding agent, successor to Gemini CLI',

  npmPackage: null, // native binary; agy updates itself, so `codemie update` skips it
  cliCommand: AGY_CLI_COMMAND,
  pathShadowCheck: false, // native installer, not the npm prefix
  installerUrls: AGY_INSTALLER_URLS,

  supportedVersion: AGY_SUPPORTED_VERSION,
  minimumSupportedVersion: AGY_MINIMUM_SUPPORTED_VERSION,
  // agy updates itself and its installer cannot pin a version: a newer 1.x is expected,
  // and agy's own updater is the way up from an older one.
  acceptsSupportedMajor: true,
  upgradeCommand: `${AGY_CLI_COMMAND} ${AGY_UPDATE_SUBCOMMAND}`,

  envMapping: {
    baseUrl: ['AGY_LLM_GATEWAY_URL'],
    apiKey: ['AGY_LLM_GATEWAY_API_KEY'],
  },

  supportedProviders: ['ai-run-sso', 'litellm', 'bearer-auth', 'azure-openai'],

  ssoConfig: {
    enabled: true,
    clientType: 'codemie-agy',
  },

  flagMappings: {
    '--task': { type: 'flag', target: '-p' },
    // agy's own --resume is an alias of --conversation; name the canonical flag.
    '--resume': { type: 'flag', target: '--conversation' },
  },

  // --reasoning-effort becomes agy's own --effort; an --effort the user passes wins. Prepended,
  // because agy stops reading flags at the first argument that is not one (a prompt).
  reasoningEffort: {
    strategy: 'cli-flag',
    flag: '--effort',
    placement: 'prepend',
    supportedLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    userOverrideFlags: ['--effort'],
  },

  // agy shares ~/.gemini with Gemini CLI: its data is in antigravity-cli/, shared config in config/
  dataPaths: {
    home: '.gemini',
  },

  // agy reads global skills from ~/.agents/skills (where CodeMie's skills setup writes them) and
  // ~/.gemini/config/skills, project ones from {cwd}/.agents/skills; one SKILL.md per skill folder
  extensionsConfig: {
    project: '.agents',
    global: '~/.agents',
    extraGlobalDirs: ['~/.gemini/config'],
    skillsEntryFile: 'SKILL.md',
  },

  mcpConfig: {
    project: {
      path: '.agents/mcp_config.json',
      jsonPath: 'mcpServers',
    },
    user: {
      path: '~/.gemini/config/mcp_config.json',
      jsonPath: 'mcpServers',
    },
  },

  lifecycle: {
    beforeRun: configureAgyGateway,
    enrichArgs: withProfileModel,
  },
};

/**
 * Antigravity CLI Adapter
 */
export class AgyPlugin extends BaseAgentAdapter {
  private hookTransformer?: HookTransformer;
  private sessionAdapter?: SessionAdapter;
  private extensionInstaller?: BaseExtensionInstaller;

  constructor(metadata: AgentMetadata = AgyPluginMetadata) {
    super(metadata);
  }

  getHookTransformer(): HookTransformer {
    return (this.hookTransformer ??= new AgyHookTransformer(this.metadata.name));
  }

  getSessionAdapter(): SessionAdapter {
    return (this.sessionAdapter ??= new AgySessionAdapter(this.metadata));
  }

  getExtensionInstaller(): BaseExtensionInstaller {
    return (this.extensionInstaller ??= new AgyExtensionInstaller(this.metadata));
  }

  /** The conversation the launch names with agy's own `--conversation <id>` / `-r <id>`; CodeMie reads `--resume`. */
  extractNativeResumeId(args: string[]): string | undefined {
    return flagValue(args, ['--conversation', '-r']);
  }

  /** `--continue` / `-c` continues agy's most recent conversation without naming it. */
  continuesNativeSession(args: string[]): boolean {
    return hasFlagBeforeSeparator(args, ['--continue', '-c']);
  }

  /**
   * A conversation is CodeMie's when the record of an earlier agy launch names it. The id may also
   * be that launch's CodeMie session id, which agy does not know: it is mapped to the conversation.
   */
  async resolveResumeOwnership(input: ResumeOwnershipInput): Promise<ResumeOwnershipResult> {
    const { resolveResumeSession } = await import('../../core/session/session-ownership.js');
    const match = resolveResumeSession(input.resumeId, isAgyAgentName);
    const conversationId = match.nativeId ?? input.resumeId;
    return {
      supported: true,
      owned: match.owned,
      nativeResumeId: match.nativeId,
      fallbackResumeCommand: `agy --conversation ${conversationId}`,
      auditData: {
        nativeAgent: 'agy',
        nativeResumeId: conversationId,
        ...(match.codemieSessionId && { codemieSessionId: match.codemieSessionId }),
      },
    };
  }

  /**
   * `agy update`, through the installer's binary when agy is not on PATH: the launch falls back to
   * that binary too (Linux and macOS), so a bare `agy` would not be found.
   */
  async getUpgradeCommand(): Promise<string> {
    if (await commandExists(AGY_CLI_COMMAND)) return `${AGY_CLI_COMMAND} ${AGY_UPDATE_SUBCOMMAND}`;
    const binaryPath = getAgyNativeBinaryPath();
    return `${/\s/.test(binaryPath) ? `"${binaryPath}"` : binaryPath} ${AGY_UPDATE_SUBCOMMAND}`;
  }

  override async isInstalled(): Promise<boolean> {
    return (await commandExists(AGY_CLI_COMMAND)) || (await readNativeVersion()) !== null;
  }

  /** Version of the agy on PATH, else of the one at the installer's location. */
  override async getVersion(): Promise<string | null> {
    return (await readVersion(AGY_CLI_COMMAND)) ?? (await readNativeVersion());
  }

  override async install(): Promise<void> {
    await this.installVersion(undefined);
  }

  /** The agy installer takes no version: every accepted channel installs the latest build. */
  override async installVersion(version?: string): Promise<string | null> {
    assertInstallableVersion(this.metadata.name, version);
    return this.installNative();
  }

  /**
   * Removes only the binary agy's installer wrote: ~/.gemini also holds Gemini CLI's and the
   * Antigravity app's data. An agy still on PATH afterwards came from another installer, so it is
   * left in place and reported, not counted as uninstalled.
   */
  override async uninstall(): Promise<void> {
    const binaryPath = getAgyNativeBinaryPath();
    await rm(binaryPath, { force: true });
    logger.debug(`[agy-plugin] Removed binary (if present): ${binaryPath}`);
    const remaining = await getCommandPath(AGY_CLI_COMMAND);
    if (remaining) {
      throw new AgentUninstallationError(
        this.metadata.displayName,
        `agy is still on PATH at ${remaining}. CodeMie did not install that copy; remove it the way it was installed.`,
      );
    }
  }

  private async installNative(): Promise<string | null> {
    try {
      const result = await installNativeAgent(this.metadata.name, AGY_INSTALLER_URLS, undefined, {
        displayName: this.metadata.displayName,
        timeout: AGY_INSTALL_TIMEOUT_MS,
        verifyCommand: AGY_CLI_COMMAND,
        verifyPath: getAgyNativeBinaryPath(),
      });

      if (!result.success) {
        throw new AgentInstallationError(this.metadata.name, `Installation failed. Output: ${result.output}`);
      }

      logger.success(`${this.metadata.displayName} installed successfully`);
      return result.installedVersion;
    } catch (error) {
      if (error instanceof AgentInstallationError) {
        throw error;
      }
      logger.error('Antigravity CLI installation failed', ...sanitizeLogArgs(createErrorContext(error)));
      throw new AgentInstallationError(
        this.metadata.name,
        `Failed to install ${this.metadata.displayName}: ${getErrorMessage(error)}`,
      );
    }
  }
}

async function readVersion(command: string): Promise<string | null> {
  try {
    const result = await exec(command, ['--version'], VERSION_PROBE_OPTIONS);
    return result.code === 0 ? parseAgyVersion(result.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * Version of the agy at the installer's location, on Linux and macOS only: on Windows the launcher
 * finds agy through PATH alone, so an agy that is not on PATH there cannot be launched.
 */
async function readNativeVersion(): Promise<string | null> {
  return process.platform === 'win32' ? null : readVersion(getAgyNativeBinaryPath());
}
