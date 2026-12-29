import { AgentMetadata, AgentAdapter, UninstallOutcome, AgentConfig, MCPConfigSummary, ExtensionsScanSummary, VersionCompatibilityResult, AgentAdapterType } from './types.js';
import { resolveAgentUpgradeCommand } from './agent-aliases.js';
import * as npm from '../../utils/processes.js';
// Tests mock processes.js only, so VERSION_PROBE_OPTIONS stays real by living in exec.js.
import { VERSION_PROBE_OPTIONS } from '@/utils/exec.js';
import { CodeMieError, NpmError, createErrorContext } from '../../utils/errors.js';
import {
  exec,
  detectGitBranch,
  detectGitRemoteRepo,
  processStartedAt,
  WRAPPER_PID_ENV,
  WRAPPER_STARTED_AT_ENV,
} from '../../utils/processes.js';
import { compareVersions, parseSemanticVersion } from '../../utils/version-utils.js';
import { logger } from '../../utils/logger.js';
import { spawn, type ChildProcess } from 'child_process';
import { constants as osConstants } from 'os';
import { randomBytes, randomUUID } from 'crypto';
import { CodeMieProxy } from '../../providers/plugins/sso/index.js';
import type { ProxyConfig } from '../../providers/plugins/sso/index.js';
import { ProviderRegistry } from '../../providers/index.js';
import type { CodeMieConfigOptions } from '../../env/types.js';
import { getRandomWelcomeMessage, getRandomGoodbyeMessage } from '../../utils/goodbye-messages.js';
import { formatTipLine, getSessionTip } from '../../utils/tips.js';
import { syncRegisteredSkills } from '../../cli/commands/skills/setup/sync.js';
import { describeProjectBinding, parseProjectBinding, PROJECT_BINDING_ENV } from '../../utils/project-binding.js';
import { renderProfileInfo } from '../../utils/profile.js';
import { describeModel, MODEL_ENV_ORIGIN_ENV, parseModelEnvOrigin, PROFILE_MODEL_ENV } from '../../utils/model-origin.js';
import chalk from 'chalk';
import { existsSync } from 'fs';
import { access, mkdir, writeFile } from 'fs/promises';
import { join, win32 as winPath } from 'path';
import { resolveHomeDir, isSamePathResolved } from '../../utils/paths.js';
import { classifyShadow, type ShadowVerdict } from '../../utils/path-shadow.js';
import { getCodemieNpmPrefix, getCodemieOrGlobalNpmPrefix, getGlobalNpmPrefix, getNpmBinDir } from '../../utils/npm-prefix.js';
import { classifyLeftovers, formatLeftoverHint } from '../../utils/uninstall-leftovers.js';
import { getMCPConfigSummary as getMCPConfigSummaryUtil } from '../../utils/mcp-config.js';
import { getExtensionsScanSummary } from '../../utils/extensions-scan.js';
import {
  executeOnSessionStart,
  executeBeforeRun,
  executeEnrichArgs,
  executeOnSessionEnd,
  executeAfterRun
} from './lifecycle-helpers.js';
import { redactSecrets } from './config-redaction.js';
import { extractGeneratedConfig } from './print-config.js';
import { isNonInteractiveEnvironment } from '../../utils/interactive.js';
import { VersionWarningStore } from '../../utils/version-warnings.js';
import { getCurrentCliVersion } from '../../utils/cli-updater.js';
import { applySystemProxyEnvironment } from '../../utils/system-proxy.js';
import { installSystemProxyDispatcher } from '../../utils/system-proxy-dispatcher.js';
import {
  ignoreClosedOutputStreams,
  installPosixSignalHandlers,
  installWin32SignalHandlers,
  type SignalHandlers,
} from './signal-handlers.js';
import {
  EXIT_DEADLINE_ENV,
  finalizeOwnRecord,
  reconcileOtherSessions,
  type ReconcilePass,
} from './session/stale-session-reconciliation.js';
import { noticeDeliveryAtExit } from './session/exit-notice.js';
import { EXIT_NETWORK_BUDGET_MS, START_PASS_EXIT_BUDGET_MS, settleStartPass } from './session/start-pass.js';
import { branchToSend } from './reduction-decision.js';

const PATH_LOOKUP_TIMEOUT_MS = 5000;

/** npm-config prefix lookup, shared per process so `codemie list` spawns npm at most once. */
let npmConfigPrefixLookup: Promise<string | null> | undefined;

function getNpmConfigPrefixOnce(): Promise<string | null> {
  npmConfigPrefixLookup ??= getGlobalNpmPrefix().catch(() => null);
  return npmConfigPrefixLookup;
}

/** Test hook: forget the memoized npm-config prefix. */
export function resetNpmConfigPrefixCache(): void {
  npmConfigPrefixLookup = undefined;
}

/** Directory part of a file path, accepting both `/` and `\` separators (mirrors the classifier). */
function dirOfPath(file: string): string {
  const i = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return i <= 0 ? file : file.slice(0, i);
}

/**
 * Base class for all agent adapters
 * Implements common logic shared by external agents
 */
export abstract class BaseAgentAdapter implements AgentAdapter {
  protected proxy: CodeMieProxy | null = null;
  /** The start pass over other sessions' records; awaited at exit within the budget */
  private startPass: ReconcilePass | null = null;
  /** Memoized PATH lookup for `cliCommand`; shared by the shadow check and launch */
  private pathMatches: Promise<string[] | null> | null = null;
  public readonly metadata: AgentMetadata;
  public readonly type = AgentAdapterType.BASE;

  constructor(metadata: AgentMetadata) {
    // Clone metadata to allow runtime overrides (e.g., CLI flags)
    this.metadata = { ...metadata };
  }

  /**
   * Override silent mode at runtime
   * Used by CLI to apply --silent flag
   *
   * @param enabled - Whether to enable silent mode
   */
  setSilentMode(enabled: boolean): void {
    this.metadata.silentMode = enabled;
  }

  /**
   * Writes a per-session analytics JSON report on session exit when the agent
   * opts in (`metadata.sessionAnalyticsReport`) and the run did not disable it
   * (`CODEMIE_SESSION_ANALYTICS_REPORT !== '0'`). Non-fatal: any failure is logged
   * and swallowed so session finalization always completes.
   */
  private async maybeWriteSessionReport(env: NodeJS.ProcessEnv): Promise<void> {
    if (!this.metadata.sessionAnalyticsReport) return;
    if (env.CODEMIE_SESSION_ANALYTICS_REPORT === '0') return;
    const sessionId = env.CODEMIE_SESSION_ID;
    if (!sessionId) return;

    try {
      const { generateSessionReport } = await import('../../cli/commands/analytics/report/session-report.js');

      // Email is available in CODEMIE_PROFILE_CONFIG (already parsed at adapter startup for other uses).
      let userEmail: string | undefined;
      if (env.CODEMIE_PROFILE_CONFIG) {
        try {
          const profileConfig = JSON.parse(env.CODEMIE_PROFILE_CONFIG) as { userEmail?: string };
          userEmail = profileConfig.userEmail || undefined;
        } catch {
          // malformed env — fall through to ConfigLoader fallback
        }
      }
      if (!userEmail) {
        try {
          const { ConfigLoader } = await import('../../utils/config.js');
          const cfg = await ConfigLoader.loadMultiProviderConfig();
          userEmail = cfg.userEmail || undefined;
        } catch {
          // no ~/.codemie config — omit email gracefully
        }
      }

      const result = await generateSessionReport({ sessionId, userEmail });
      if (result.written) {
        logger.debug(`[${this.displayName}] Session analytics report written: ${result.written}`);
      } else {
        logger.debug(`[${this.displayName}] No analytics data for session ${sessionId}; report skipped`);
      }
    } catch (err) {
      logger.warn(`[${this.displayName}] Session analytics report failed (non-fatal)`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Get metrics configuration for this agent
   * Used by post-processor to filter/sanitize metrics
   */
  getMetricsConfig(): import('./types.js').AgentMetricsConfig | undefined {
    return this.metadata.metricsConfig;
  }

  get ownedSubcommands(): string[] | undefined {
    return this.metadata.ownedSubcommands;
  }

  /**
   * Get MCP configuration summary for this agent
   * Uses agent's mcpConfig metadata to read config files
   *
   * @param cwd - Current working directory
   * @returns MCP configuration summary with counts and server names
   */
  async getMCPConfigSummary(cwd: string): Promise<MCPConfigSummary> {
    return getMCPConfigSummaryUtil(this.metadata.mcpConfig, cwd);
  }

  /**
   * Get extensions scan summary for session metrics
   * Counts agents/commands/skills/hooks/rules at project and global scopes
   *
   * @param cwd - Current working directory
   * @returns Extensions scan summary with counts per scope
   */
  async getExtensionsSummary(cwd: string): Promise<ExtensionsScanSummary> {
    return getExtensionsScanSummary(this.metadata.extensionsConfig, cwd);
  }

  get name(): string {
    return this.metadata.name;
  }

  get displayName(): string {
    return this.metadata.displayName;
  }

  get description(): string {
    return this.metadata.description;
  }

  /**
   * Install agent via npm (latest version)
   */
  async install(): Promise<void> {
    if (!this.metadata.npmPackage) {
      throw new Error(`${this.displayName} is built-in and cannot be installed`);
    }

    try {
      await npm.installGlobal(this.metadata.npmPackage);
    } catch (error: unknown) {
      if (error instanceof NpmError) {
        throw new Error(`Failed to install ${this.displayName}: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * Install agent via npm with specific version
   * Resolves 'supported' to the version from metadata.supportedVersion
   *
   * Override in agent plugins for non-npm installation (e.g., native installers)
   *
   * @param version - Specific version, 'supported', or undefined for latest
   */
  async installVersion(version?: string): Promise<string | null> {
    if (!this.metadata.npmPackage) {
      throw new Error(`${this.displayName} is built-in and cannot be installed`);
    }

    // Resolve 'supported' to actual version from metadata
    let resolvedVersion: string | undefined = version;
    if (version === 'supported') {
      if (!this.metadata.supportedVersion) {
        throw new Error(`${this.displayName}: No supported version defined in metadata`);
      }
      resolvedVersion = this.metadata.supportedVersion;
      logger.debug('Resolved version', {
        from: 'supported',
        to: resolvedVersion,
      });
    }

    try {
      await npm.installGlobal(this.metadata.npmPackage, { version: resolvedVersion });
    } catch (error: unknown) {
      if (error instanceof NpmError) {
        throw new Error(`Failed to install ${this.displayName}: ${error.message}`);
      }
      throw error;
    }

    try {
      return await this.getVersion();
    } catch {
      return null;
    }
  }

  /**
   * Uninstall agent via npm, then verify no package of the agent's command is left in the
   * effective prefix. Foreign installs (other prefixes, package managers) are only reported.
   */
  async uninstall(): Promise<UninstallOutcome | void> {
    if (!this.metadata.npmPackage) {
      throw new Error(`${this.displayName} is built-in and cannot be uninstalled`);
    }

    let removed: boolean;
    try {
      ({ removed } = await npm.uninstallGlobal(this.metadata.npmPackage));
    } catch (error: unknown) {
      if (error instanceof NpmError) {
        throw new Error(`Failed to uninstall ${this.displayName}: ${error.message}`);
      }
      throw error;
    }

    if (!this.metadata.cliCommand) {
      return { removed, foreign: [] };
    }

    const prefix = await getCodemieOrGlobalNpmPrefix();
    const report = await classifyLeftovers(this.metadata.cliCommand, { prefix });

    if (report.leftBehind.length > 0) {
      const globalPrefix = prefix === null || (await isSamePathResolved(prefix, (await getGlobalNpmPrefix()) ?? ''));
      const paths = report.leftBehind.map(l => l.path).join(', ');
      throw new CodeMieError(
        `Failed to uninstall ${this.displayName}: still present: ${paths}. ${formatLeftoverHint(report, prefix, globalPrefix)}`
      );
    }
    for (const path of report.foreign) {
      logger.warn(`Another ${this.metadata.cliCommand} remains on PATH and was not removed: ${path}`);
    }
    if (report.unverified) {
      logger.warn(`Could not verify removal of ${this.displayName}: PATH lookup gave no answer`);
    }
    return { removed, foreign: report.foreign };
  }

  /**
   * Additional installation steps (default: no-op)
   * Override in agent plugins to add custom installation logic
   *
   * @param _options - Typed installation options (unused in base implementation)
   */
  async additionalInstallation(_options?: import('./types.js').AgentInstallationOptions): Promise<void> {
    // Default implementation: do nothing
    // Override in agent plugins to add custom installation logic
  }

  /**
   * Check if agent is installed (cross-platform)
   */
  async isInstalled(): Promise<boolean> {
    if (!this.metadata.cliCommand) {
      return true; // Built-in agents are always "installed"
    }

    try {
      // Use commandExists which handles Windows (where) vs Unix (which)
      const { commandExists } = await import('../../utils/processes.js');
      return await commandExists(this.metadata.cliCommand);
    } catch {
      return false;
    }
  }

  /**
   * PATH matches for `cliCommand` in PATH order, memoized per adapter instance.
   * `null` when the lookup failed or exceeded the 5000 ms deadline; `[]` when nothing matched.
   */
  getPathMatches(): Promise<string[] | null> {
    const command = this.metadata.cliCommand;
    if (!command) return Promise.resolve(null);
    this.pathMatches ??= (async (): Promise<string[] | null> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), PATH_LOOKUP_TIMEOUT_MS);
      });
      try {
        const lookup = await Promise.race([npm.getCommandMatches(command, PATH_LOOKUP_TIMEOUT_MS), timeout]);
        return lookup !== 'timeout' && lookup.status === 'answered' ? lookup.matches : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })();
    return this.pathMatches;
  }

  /**
   * Fallback when the derived prefix has no shim: CodeMie may run from another global prefix than
   * the one `install` used. Only when the agent is nowhere on PATH, look at the npm-config prefix.
   * Never throws; any failure yields `missing`.
   */
  private async probeNpmConfigPrefix(cliCommand: string, derivedPrefix: string): Promise<ShadowVerdict> {
    const missing: ShadowVerdict = { status: 'missing' };
    try {
      const matches = await this.getPathMatches();
      if (matches === null) return { status: 'unknown' };
      if (matches.length > 0) return missing;

      const npmPrefix = await getNpmConfigPrefixOnce();
      if (!npmPrefix || npmPrefix === derivedPrefix) return missing;
      const managedDir = getNpmBinDir(npmPrefix, 'win32');
      const shimPath = winPath.join(managedDir, `${cliCommand}.cmd`);
      await access(shimPath);
      return { status: 'missing-on-path', managedDir, shimPath };
    } catch {
      return missing;
    }
  }

  /**
   * Whether another install of this agent shadows the CodeMie-managed one on PATH.
   * Windows only; never throws. `unknown` when the agent opts out, the prefix is unresolved
   * (npm is only spawned to find it when `resolvePrefix` is set) or the lookup failed.
   */
  async checkPathShadow(opts: { resolvePrefix?: boolean } = {}): Promise<ShadowVerdict> {
    const unknown: ShadowVerdict = { status: 'unknown' };
    const { cliCommand, npmPackage, pathShadowCheck } = this.metadata;
    if (process.platform !== 'win32' || !cliCommand || !npmPackage || pathShadowCheck === false) {
      return unknown;
    }

    try {
      const prefix = getCodemieNpmPrefix() ?? (opts.resolvePrefix ? await getCodemieOrGlobalNpmPrefix() : null);
      if (!prefix) return unknown;
      const managedDir = getNpmBinDir(prefix, 'win32');

      // Probe the managed shim first: without one the agent is 'missing' (barring the npm-config fallback).
      const managedShimPath = winPath.join(managedDir, `${cliCommand}.cmd`);
      try {
        await access(managedShimPath);
      } catch {
        if (opts.resolvePrefix) return { status: 'missing' };
        return this.probeNpmConfigPrefix(cliCommand, prefix);
      }

      const matches = await this.getPathMatches();
      if (matches === null) return unknown;
      // U+FFFD means where.exe output was not UTF-8 (OEM code page, non-ASCII profile): the folder
      // cannot be compared reliably, so stay silent rather than warn about a healthy install.
      if (matches.some((m) => m.includes('�'))) return unknown;

      // The classifier compares synchronously; resolve directory equality up front.
      const sameDir = new Map<string, boolean>();
      for (const m of matches) {
        const dir = dirOfPath(m);
        if (!sameDir.has(dir)) sameDir.set(dir, await isSamePathResolved(dir, managedDir));
      }
      return classifyShadow({
        matches,
        managedDir,
        managedShimPath,
        samePath: (a, b) => b === managedDir && (sameDir.get(a) ?? false),
      });
    } catch (error) {
      logger.debug(`[${this.displayName}] PATH shadow check failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return unknown;
    }
  }

  /**
   * Get agent version
   */
  async getVersion(): Promise<string | null> {
    if (!this.metadata.cliCommand) {
      return null;
    }

    try {
      const result = await exec(this.metadata.cliCommand, ['--version'], VERSION_PROBE_OPTIONS);
      return result.stdout.trim();
    } catch (error) {
      logger.debug(`Version probe failed for ${this.metadata.cliCommand}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Check if installed version is compatible with CodeMie
   * Compares installed version against metadata.supportedVersion and
   * metadata.minimumSupportedVersion. Agents override getVersion() only;
   * the comparison logic is shared for all agents.
   *
   * @returns Version compatibility result with status and version info
   */
  async checkVersionCompatibility(): Promise<VersionCompatibilityResult> {
    const supportedVersion = this.metadata.supportedVersion || 'latest';
    const minimumSupportedVersion = this.metadata.minimumSupportedVersion;

    const installedVersion = await this.getVersion();

    logger.debug('Checking version compatibility', {
      agent: this.metadata.name,
      installedVersion,
      supportedVersion,
      minimumSupportedVersion,
    });

    if (!installedVersion) {
      return {
        compatible: false,
        installedVersion: null,
        supportedVersion,
        isSupported: false,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion,
      };
    }

    if (!this.metadata.supportedVersion) {
      return {
        compatible: true,
        installedVersion,
        supportedVersion: 'latest',
        isSupported: true,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion,
      };
    }

    try {
      const comparison = compareVersions(installedVersion, supportedVersion);
      const hasUpdate = comparison < 0;
      const isSupported = comparison === 0 || (
        this.metadata.acceptsSupportedMajor === true &&
        parseSemanticVersion(installedVersion).major === parseSemanticVersion(supportedVersion).major
      );

      let isBelowMinimum = false;
      if (minimumSupportedVersion) {
        const minimumComparison = compareVersions(installedVersion, minimumSupportedVersion);
        isBelowMinimum = minimumComparison < 0;
      }

      logger.debug('Version comparison result', {
        agent: this.metadata.name,
        comparison,
        installedVersion,
        supportedVersion,
        minimumSupportedVersion,
        compatible: comparison <= 0,
        isSupported,
        isNewer: comparison > 0,
        hasUpdate,
        isBelowMinimum,
      });

      return {
        compatible: comparison <= 0,
        installedVersion,
        supportedVersion,
        isSupported,
        isNewer: comparison > 0,
        hasUpdate,
        isBelowMinimum,
        minimumSupportedVersion,
      };
    } catch (error) {
      const errorContext = createErrorContext(error, { agent: this.metadata.name });
      const isParseError =
        error instanceof Error && error.message.includes('Invalid semantic version');

      if (isParseError) {
        logger.warn('Non-standard version format detected, treating as incompatible', {
          ...errorContext,
          operation: 'checkVersionCompatibility',
          installedVersion,
          supportedVersion,
          minimumSupportedVersion,
        });
      } else {
        logger.error('Version compatibility check failed unexpectedly', {
          ...errorContext,
          operation: 'checkVersionCompatibility',
          installedVersion,
          supportedVersion,
          minimumSupportedVersion,
        });
      }

      return {
        compatible: false,
        installedVersion,
        supportedVersion,
        isSupported: false,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion,
      };
    }
  }

  /**
   * Emit a one-time notice when the installed version is not supported
   * (see {@link checkVersionCompatibility}), then record the marker so later
   * launches stay silent until the recommendation itself moves.
   *
   * Never prompts, never blocks, never throws — a failure to read or write the
   * marker store must not stop the agent from launching.
   */
  async warnOnceIfUntested(): Promise<void> {
    try {
      if (!this.metadata.supportedVersion) {
        return;
      }

      const compat = await this.checkVersionCompatibility();
      const { installedVersion, supportedVersion, isSupported } = compat;
      if (!installedVersion || isSupported) {
        return;
      }

      let alreadyWarned = false;
      try {
        alreadyWarned = await VersionWarningStore.hasWarned(
          this.metadata.name,
          installedVersion,
          supportedVersion
        );
      } catch (error) {
        logger.warn('[warnOnceIfUntested] hasWarned failed, re-emitting notice', {
          agent: this.metadata.name,
          error: String(error),
        });
      }
      if (alreadyWarned) {
        return;
      }

      const codemieVersion = (await getCurrentCliVersion()) ?? 'unknown';
      const notice =
        `CodeMie recommends ${this.displayName} v${supportedVersion}; ` +
        `you are running v${installedVersion} (CodeMie v${codemieVersion}).`;

      logger.warn(notice, {
        agent: this.metadata.name,
        installedVersion,
        supportedVersion,
        codemieVersion,
      });

      // stdout is a JSON-RPC stream in silent/ACP mode — the log line above is
      // the only channel there.
      if (!this.metadata.silentMode && !isNonInteractiveEnvironment()) {
        console.error();
        console.error(chalk.yellow(`⚠  ${notice}`));
        console.error(chalk.white('   Continuing. To switch to the recommended version, run:'));
        console.error(chalk.blueBright(`     ${await resolveAgentUpgradeCommand(this)}`));
        console.error();
      }

      try {
        await VersionWarningStore.recordWarning(
          this.metadata.name,
          installedVersion,
          supportedVersion,
          codemieVersion
        );
      } catch (error) {
        logger.warn('[warnOnceIfUntested] recordWarning failed, notice will repeat', {
          agent: this.metadata.name,
          error: String(error),
        });
      }
    } catch (error) {
      logger.warn('[warnOnceIfUntested] non-fatal error, proceeding', { error: String(error) });
    }
  }

  /**
   * Refuse to launch on a version CodeMie knows is broken against its backend.
   *
   * This is the only remaining hard gate: `minimumSupportedVersion` marks
   * versions with known protocol breaks, where launching produces corrupted
   * output rather than a degraded experience. Everything above the minimum is
   * a recommendation handled by {@link warnOnceIfUntested}.
   */
  private async blockIfBelowMinimum(): Promise<void> {
    if (!this.metadata.supportedVersion || !this.metadata.minimumSupportedVersion) {
      return;
    }

    const compat = await this.checkVersionCompatibility();
    if (!compat.isBelowMinimum) {
      return;
    }

    const installedDisplay = compat.installedVersion ?? 'unknown';
    const minimumDisplay = compat.minimumSupportedVersion ?? 'unknown';
    const upgradeCommand = await resolveAgentUpgradeCommand(this);
    const message =
      `${this.displayName} v${installedDisplay} is below the minimum supported version ` +
      `v${minimumDisplay}. Run: ${upgradeCommand}`;

    if (this.metadata.silentMode) {
      // In silent/ACP mode stdout is a JSON-RPC stream — never write prose to it.
      // Throw so the caller gets a structured error and the logger captures it.
      throw new Error(message);
    }

    logger.error(message, {
      agent: this.metadata.name,
      installedVersion: compat.installedVersion,
      minimumSupportedVersion: compat.minimumSupportedVersion,
    });

    console.error();
    console.error(chalk.red(`✗ ${this.displayName} v${installedDisplay} is no longer supported`));
    console.error(chalk.red(`  Minimum required version: v${minimumDisplay}`));
    console.error(
      chalk.white(`  Recommended version:      v${compat.supportedVersion} `) +
      chalk.green('(recommended)')
    );
    console.error();
    console.error(chalk.white('  This version is known to be incompatible with CodeMie.'));
    console.error(chalk.white('  Upgrade with:'));
    console.error(chalk.blueBright(`     ${upgradeCommand}`));
    console.error();
    process.exit(1);
  }

  /**
   * Run the agent
   */
  async run(
    args: string[],
    envOverrides?: Record<string, string>,
    runOptions?: { dryRun?: boolean },
  ): Promise<void> {
    try {
      await this.runSession(args, envOverrides, runOptions);
    } catch (error) {
      // A setup step that throws before the exit step leaves the start pass unsettled
      await this.settleStartPass(Date.now());
      throw error;
    }
  }

  private async runSession(
    args: string[],
    envOverrides?: Record<string, string>,
    runOptions?: { dryRun?: boolean },
  ): Promise<void> {
    ignoreClosedOutputStreams();

    // Version handling (EPMCDME-13734): known-broken versions are refused,
    // everything else is a one-time recommendation — no prompts, no re-nagging.
    await this.blockIfBelowMinimum();
    await this.warnOnceIfUntested();

    // Generate session ID at the very start - this is the source of truth
    // All components (logger, metrics, proxy) will use this same session ID
    const sessionId = randomUUID();

    // Detect repository and branch once at session start so all downstream
    // components (proxy config, metrics sender, etc.) can reuse without re-computing
    const workingDir = process.cwd();
    const repoParts = workingDir.split(/[/\\]/).filter((p: string) => p.length > 0);
    const filesystemRepository = repoParts.length >= 2
      ? `${repoParts[repoParts.length - 2]}/${repoParts[repoParts.length - 1]}`
      : repoParts[repoParts.length - 1] || 'unknown';

    const [sessionBranch, remoteRepository] = await Promise.all([
      detectGitBranch(workingDir),
      detectGitRemoteRepo(workingDir),
    ]);

    // Use canonical owner/repo from git remote as primary; fall back to filesystem path
    const sessionRepository = remoteRepository ?? filesystemRepository;

    // Merge environment variables
    let env: NodeJS.ProcessEnv = {
      ...process.env,
      ...envOverrides,
      CODEMIE_SESSION_ID: sessionId,
      CODEMIE_AGENT: this.metadata.name,
      CODEMIE_CLIENT_TYPE: this.metadata.ssoConfig?.clientType || 'codemie-cli',
      CODEMIE_REPOSITORY: sessionRepository,
      ...(sessionBranch && { CODEMIE_GIT_BRANCH: sessionBranch }),
      // The session's owner: a later start finalizes the record once this process is gone
      [WRAPPER_PID_ENV]: String(process.pid),
      [WRAPPER_STARTED_AT_ENV]: String(processStartedAt())
    };

    // Initialize logger with session ID
    const { logger } = await import('../../utils/logger.js');
    logger.setSessionId(sessionId);

    // Must precede setupProxy(): in-process fetch gets per-request routing and
    // the spawned agent inherits the best-effort proxy environment in `env`.
    await this.primeSystemProxyEnv(env);

    // Setup proxy with the session ID (already in env)
    await this.setupProxy(env);

    // Lifecycle hook: session start (provider-aware)
    await executeOnSessionStart(this, this.metadata.lifecycle, this.metadata.name, sessionId, env);

    // Finalize and deliver other sessions' stranded / undelivered records through this launch
    if (!runOptions?.dryRun) {
      this.startPass = reconcileOtherSessions({ env, ownSessionId: sessionId });
    }

    // Show welcome message with session info (skip in silent mode)
    if (!this.metadata.silentMode) {
      const profileName = env.CODEMIE_PROFILE_NAME || 'default';
      const provider = env.CODEMIE_PROVIDER || 'unknown';
      const cliVersion = env.CODEMIE_CLI_VERSION || 'unknown';
      // The origin describes the launcher's model; an agent that picked another one in setupProxy
      // (Codex, Kimi catalog resolution) must not credit CODEMIE_MODEL for its own choice.
      const launcherModelKept = env.CODEMIE_MODEL === envOverrides?.CODEMIE_MODEL;
      const model = describeModel(
        env.CODEMIE_MODEL || 'unknown',
        launcherModelKept ? parseModelEnvOrigin(env[MODEL_ENV_ORIGIN_ENV]) : undefined,
        env[PROFILE_MODEL_ENV] || undefined
      );
      const codeMieUrl = env.CODEMIE_URL;
      // The launcher's binding and project; never re-resolved here (EPMCDME-15411).
      const project = describeProjectBinding(
        parseProjectBinding(env[PROJECT_BINDING_ENV]),
        env.CODEMIE_PROJECT || undefined
      );

      // Display ASCII logo with configuration
      console.log(
        renderProfileInfo({
          profile: profileName,
          provider,
          model,
          codeMieUrl,
          project,
          agent: this.metadata.name,
          cliVersion,
          sessionId
        })
      );

      // Show random welcome message
      console.log(chalk.cyan.bold(getRandomWelcomeMessage()));

      const startTip = getSessionTip('start');
      if (startTip) {
        console.log('');
        console.log(formatTipLine(startTip));
      }
      console.log(''); // Empty line for spacing

      // Silently sync registered skills in background (fire-and-forget)
      syncRegisteredSkills(profileName, process.cwd()).catch(() => {});
    }

    // Transform CODEMIE_* → agent-specific env vars (based on envMapping)
    env = this.transformEnvVars(env);

    // Lifecycle hook: beforeRun (provider-aware)
    // Can override or extend env transformations, setup config files
    env = await executeBeforeRun(this, this.metadata.lifecycle, this.metadata.name, env, this.extractConfig(env));

    if (runOptions?.dryRun) {
      try {
        const generatedConfig = extractGeneratedConfig(env);
        console.log(JSON.stringify(redactSecrets(generatedConfig), null, 2));
      } finally {
        // setupProxy() (called earlier in this method) may have started a real
        // listening server for SSO/JWT-auth profiles. Without stopping it here,
        // the process never exits after printing the config.
        if (this.proxy) {
          await this.proxy.stop();
          this.proxy = null;
        }
      }
      return;
    }

    // Merge modified env back into process.env
    // This ensures enrichArgs hook can access variables set by beforeRun
    Object.assign(process.env, env);

    // Lifecycle hook: enrichArgs (provider-aware)
    // Enrich args with agent-specific defaults (e.g., --profile, --model)
    // Must run AFTER beforeRun so env vars are available
    let enrichedArgs = await executeEnrichArgs(this.metadata.lifecycle, this.metadata.name, args, this.extractConfig(env), env);

    // Apply argument transformations using declarative flagMappings
    let transformedArgs: string[];

    if (this.metadata.flagMappings) {
      const { transformFlags } = await import('./flag-transform.js');
      transformedArgs = transformFlags(enrichedArgs, this.metadata.flagMappings, this.extractConfig(env));
    } else {
      transformedArgs = enrichedArgs;
    }

    // Central reasoning-effort injection (Approach A).
    // Runs after enrichArgs and transformFlags so args are in their final form.
    if (this.metadata.reasoningEffort && env.CODEMIE_REASONING_EFFORT) {
      const { applyReasoningEffort } = await import('./reasoning-effort.js');
      transformedArgs = applyReasoningEffort(
        transformedArgs,
        env,
        this.metadata.reasoningEffort,
        env.CODEMIE_REASONING_EFFORT,
        this.metadata.name,
      ).args;
    } else if (env.CODEMIE_REASONING_EFFORT) {
      // Agent declared no reasoningEffort block — warn and continue (spec §6.4).
      logger.warn(`[${this.metadata.name}] --reasoning-effort is set but not supported; ignoring`);
      console.error(chalk.yellow(`⚠  --reasoning-effort is not supported for ${this.displayName}; ignoring.`));
    }

    // Log configuration (CODEMIE_* + transformed agent-specific vars)
    logger.debug('=== Agent Configuration ===');
    const codemieVars = Object.keys(env)
      .filter(k => k.startsWith('CODEMIE_'))
      .sort();

    for (const key of codemieVars) {
      const value = env[key];
      if (value) {
        if (key.includes('KEY') || key.includes('TOKEN')) {
          const masked = value.length > 12
            ? value.substring(0, 8) + '***' + value.substring(value.length - 4)
            : '***';
          logger.debug(`${key}: ${masked}`);
        } else if (key === 'CODEMIE_PROFILE_CONFIG') {
          logger.debug(`${key}: <config object>`);
        } else {
          logger.debug(`${key}: ${value}`);
        }
      }
    }

    if (this.metadata.envMapping) {
      const agentVars = [
        ...(this.metadata.envMapping.baseUrl || []),
        ...(this.metadata.envMapping.apiKey || []),
        ...(this.metadata.envMapping.model || []),
        ...(this.metadata.envMapping.haikuModel || []),
        ...(this.metadata.envMapping.sonnetModel || []),
        ...(this.metadata.envMapping.opusModel || []),
      ].sort();

      if (agentVars.length > 0) {
        logger.debug('--- Agent-Specific Variables ---');
        for (const key of agentVars) {
          const value = env[key];
          if (value) {
            if (key.toLowerCase().includes('key') || key.toLowerCase().includes('token')) {
              const masked = value.length > 12
                ? value.substring(0, 8) + '***' + value.substring(value.length - 4)
                : '***';
              logger.debug(`${key}: ${masked}`);
            } else {
              logger.debug(`${key}: ${value}`);
            }
          }
        }
      }
    }

    logger.debug('=== End Configuration ===');

    // Shared cleanup: stop proxy and flush analytics (the final sync stops at the deadline)
    const cleanup = async (deadlineMs?: number) => {
      if (this.proxy) {
        logger.debug(`[${this.displayName}] Stopping proxy and flushing analytics...`);
        await this.proxy.stop({ deadlineMs });
        this.proxy = null;
        logger.debug(`[${this.displayName}] Proxy cleanup complete`);
      }
    };

    // Run the session-end hook, then release the proxy. The hook is agent- and
    // provider-supplied and is not guaranteed to guard its own body; letting it
    // throw here would skip cleanup(), stranding the proxy and its final metrics
    // sync, and would leave the exit handler's promise unsettled. Since this now
    // runs on signal exits too, that would happen on every Ctrl+C.
    //
    // Every network step from here shares one EXIT_NETWORK_BUDGET_MS deadline: the start pass
    // still running (its first half at most), the plugin's session end, the own-record step and the proxy's final sync.
    const endSessionAndCleanup = async (exitCode: number) => {
      const deadlineMs = Date.now() + EXIT_NETWORK_BUDGET_MS;
      env[EXIT_DEADLINE_ENV] = String(deadlineMs);
      try {
        await this.settleStartPass(Date.now() + START_PASS_EXIT_BUDGET_MS);
        try {
          await executeOnSessionEnd(this, this.metadata.lifecycle, this.metadata.name, exitCode, env);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.error(`[${this.displayName}] onSessionEnd hook failed (non-blocking): ${msg}`);
        }
        try {
          await finalizeOwnRecord(sessionId, { env, deadlineMs });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.error(`[${this.displayName}] Own session record step failed (non-blocking): ${msg}`);
        }
        await noticeDeliveryAtExit(sessionId, processStartedAt(), !this.metadata.silentMode);
      } finally {
        await cleanup(deadlineMs);
      }
    };

    // --- Built-in agent path (customRunHandler) ---
    // Used when no external binary is available but a built-in handler exists.
    // The handler receives args plus AgentConfig (which carries the profile name).
    if (this.metadata.isBuiltIn && this.metadata.customRunHandler && !this.metadata.cliCommand) {
      // process.env was already merged at line 430; no second assign needed.
      const agentConfig = this.extractConfig(env);
      logger.debug(`[${this.displayName}] Using built-in handler (no external binary)`);

      try {
        // Pass original args (pre-enrichArgs) so the handler can parse its own flags
        // (e.g. --task, --debug). enrichArgs transforms args into the external binary
        // subcommand format and must not corrupt the built-in handler's arg parsing.
        await this.metadata.customRunHandler(args, {}, agentConfig);

        await endSessionAndCleanup(0);
        await executeAfterRun(this, this.metadata.lifecycle, this.metadata.name, 0, env);

        this.renderSessionEnd();
        return;
      } catch (error) {
        await endSessionAndCleanup(1);
        await executeAfterRun(this, this.metadata.lifecycle, this.metadata.name, 1, env);
        throw error;
      }
    }

    if (!this.metadata.cliCommand) {
      throw new Error(`${this.displayName} has no CLI command configured`);
    }

    try {
      // Log command execution
      logger.debug(`Executing: ${this.metadata.cliCommand} ${transformedArgs.join(' ')}`);

      // Spawn the CLI command with inherited stdio
      // Resolve full path to handle:
      // - Windows: avoid shell: true deprecation (DEP0190)
      // - Unix: find binaries in ~/.local/bin even when not in PATH
      const isWindows = process.platform === 'win32';
      let commandPath = this.metadata.cliCommand;

      // Try to resolve full path via PATH first
      // Reuse the memoized PATH lookup (shared with the shadow check) so launch costs one lookup.
      const memoizedMatches = await this.getPathMatches();
      let resolvedPath: string | null = memoizedMatches?.[0] ?? null;
      if (!resolvedPath) {
        const { getCommandPath } = await import('../../utils/processes.js');
        resolvedPath = await getCommandPath(this.metadata.cliCommand);
      }
      if (resolvedPath) {
        commandPath = isWindows && /[ \t,;=()&|<>^%[\]{}]/.test(resolvedPath) ? `"${resolvedPath}"` : resolvedPath;
        logger.debug(`Resolved command path: ${resolvedPath}`);
      } else if (!isWindows) {
        // On Unix, check common installation paths if command not found in PATH
        // Native installers (e.g., Claude, Gemini) place binaries in ~/.local/bin/
        const { resolveHomeDir } = await import('../../utils/paths.js');
        const fs = await import('fs');
        const localBinPath = resolveHomeDir(`.local/bin/${this.metadata.cliCommand}`);
        try {
          await fs.promises.access(localBinPath, fs.constants.X_OK);
          commandPath = localBinPath;
          logger.debug(`Found command at local bin path: ${localBinPath}`);
        } catch {
          const agentBinPath = this.metadata.dataPaths?.binary
            ? resolveHomeDir(this.metadata.dataPaths.binary)
            : undefined;

          if (agentBinPath) {
            try {
              await fs.promises.access(agentBinPath, fs.constants.X_OK);
              commandPath = agentBinPath;
              logger.debug(`Found command at agent bin path: ${agentBinPath}`);
            } catch (error) {
              const code = error && typeof error === 'object' && 'code' in error
                ? String((error as NodeJS.ErrnoException).code)
                : undefined;

              if (code === 'EACCES' || code === 'EPERM') {
                throw new Error(`${this.displayName} binary is not executable: ${agentBinPath}`);
              }

              logger.debug(`Agent binary path not usable: ${agentBinPath}`, {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      }

      // getCommandPath() may return null (binary not in PATH), leaving commandPath as the raw
      // unquoted absolute path from plugin metadata. CMD.EXE treats bare '(' as a group delimiter
      // and tab , ; = as token delimiters, so a path like C:\Users\Name(Org\...\bin\cmd.exe or
      // C:\Users\Name;Org\... must be quoted before shell: true spawn.
      if (isWindows && /[ \t,;=()&|<>^%[\]{}]/.test(commandPath) && !commandPath.startsWith('"')) {
        commandPath = `"${commandPath}"`;
      }

      // When shell: true is needed (Windows), merge args into command to avoid DEP0190
      // Node.js deprecation warning: shell mode doesn't escape array arguments, only concatenates them
      let finalCommand = commandPath;
      let finalArgs = transformedArgs;

      if (isWindows && transformedArgs.length > 0) {
        // Quote arguments containing spaces or special characters
        const quotedArgs = transformedArgs.map(arg =>
          /[ "()&|<>^%[\]{}]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
        );
        finalCommand = `${commandPath} ${quotedArgs.join(' ')}`;
        finalArgs = [];
      }

      const child = spawn(finalCommand, finalArgs, {
        stdio: 'inherit',
        env,
        shell: isWindows, // Windows requires shell for .cmd/.bat executables
        windowsHide: isWindows // Hide console window on Windows
      });

      const { removeSignalHandlers, removeInterruptHandlers, reapOrphans, onChildGone, fallbackSignal } =
        this.installSignalHandlers(child, isWindows);

      return new Promise((resolve, reject) => {
        child.on('error', async (error) => {
          onChildGone();
          // Remove signal handlers to prevent memory leaks
          removeSignalHandlers();

          // Lifecycle hook: session end, then proxy cleanup (triggers final sync)
          await endSessionAndCleanup(1);

          // Lifecycle hook: afterRun (provider-aware)
          await executeAfterRun(this, this.metadata.lifecycle, this.metadata.name, 1, env);

          reject(new Error(`Failed to start ${this.displayName}: ${error.message}`));
        });

        child.on('exit', async (code, signal) => {
          try {
            // Before onChildGone: the fallback timer and the signal handlers must
            // outlive the wait for what a launcher left behind.
            await reapOrphans(signal);
            onChildGone();
            // POSIX keeps only its SIGHUP handler until this path ends, so a
            // closing terminal does not kill the wrapper mid-finalization.
            removeInterruptHandlers();

            // Show shutting down message (skip in silent mode)
            if (!this.metadata.silentMode) {
              console.log(''); // Empty line for spacing
              console.log(chalk.yellow('Shutting down...'));
            }

            // Grace period: wait for any final API calls from the external agent
            // Many agents (Claude, Gemini) send telemetry/session data on shutdown
            if (this.proxy) {
              const gracePeriodMs = 2000; // 2 seconds
              logger.debug(`[${this.displayName}] Waiting ${gracePeriodMs}ms grace period for final API calls...`);
              await new Promise(resolve => setTimeout(resolve, gracePeriodMs));
            }

            // Preserve signal information for lifecycle hooks. A null exit code
            // means the process was terminated by a signal; agents still need the
            // session-end hook to finalize metrics. After the fallback's SIGKILL the
            // hooks see the signal the wrapper forwarded, not SIGKILL.
            const exitSignal = fallbackSignal() ?? signal;
            if (exitSignal) {
              env.CODEMIE_EXIT_SIGNAL = exitSignal;
            }
            const effectiveExitCode = code ?? 1;

            // Lifecycle hook: session end, then proxy cleanup
            await endSessionAndCleanup(effectiveExitCode);

            // Lifecycle hook: afterRun (provider-aware)
            if (code !== null) {
              await executeAfterRun(this, this.metadata.lifecycle, this.metadata.name, code, env);
            }

            // Write the per-session analytics report (gated, non-fatal).
            await this.maybeWriteSessionReport(env);

            this.renderSessionEnd();

            // Claude handles the launcher's intentional SIGTERM and exits with 128 + 15.
            const switched = this.metadata.name === 'claude' && code === 143 && process.env.CODEMIE_CLAUDE_SWITCHING === '1';
            if (code === 0 || switched) {
              resolve();
            } else {
              reject(new Error(`${this.displayName} exited with code ${code}`));
            }
          } catch (error) {
            reject(error);
          } finally {
            removeSignalHandlers();
            // A rejection would end in the CLI's generic failure exit (1); the
            // killed agent's wrapper exits as the forwarded signal instead.
            const firedFor = fallbackSignal();
            if (firedFor) {
              process.exit(128 + osConstants.signals[firedFor]);
            }
          }
        });
      });
    } catch (error) {

      // Lifecycle hook: session end, then proxy cleanup (triggers final sync)
      await endSessionAndCleanup(1);

      // Lifecycle hook: afterRun (provider-aware)
      await executeAfterRun(this, this.metadata.lifecycle, this.metadata.name, 1, env);

      throw error;
    }
  }

  private async settleStartPass(deadlineMs: number): Promise<void> {
    const pass = this.startPass;
    this.startPass = null;
    if (pass) await settleStartPass(pass, deadlineMs, this.displayName);
  }

  /**
   * Install the wrapper's signal handlers for a spawned agent. `fallbackSignal`
   * is the forwarded signal the 10 s fallback fired for, if it did.
   */
  private installSignalHandlers(child: ChildProcess, isWindows: boolean): SignalHandlers {
    return isWindows
      ? installWin32SignalHandlers(child, this.displayName)
      : installPosixSignalHandlers(child, this.displayName);
  }

  /**
   * Render the session-end goodbye block: random goodbye message, one
   * rotation-tracked tip, and the Powered-by line. Single source of truth for
   * both exit paths (built-in handler and spawned binary). No-op in silent
   * mode, where stdout may be a JSON-RPC stream.
   */
  private renderSessionEnd(): void {
    if (this.metadata.silentMode) {
      return;
    }
    console.log(chalk.cyan.bold(getRandomGoodbyeMessage()));
    const endTip = getSessionTip('end');
    if (endTip) {
      console.log('');
      console.log(formatTipLine(endTip));
    }
    console.log(''); // Spacing before powered by
    console.log(chalk.cyan('Powered by AI/Run CodeMie CLI'));
    console.log(''); // Empty line for spacing
  }

  /**
   * Check if proxy should be used for this agent/provider combination
   */
  private shouldUseProxy(env: NodeJS.ProcessEnv): boolean {
    const providerName = env.CODEMIE_PROVIDER;
    if (!providerName) return false;

    const provider = ProviderRegistry.getProvider(providerName);

    // Providers with no authentication requirement never route through the proxy.
    // This also guards against stale CODEMIE_AUTH_METHOD='jwt' values persisting
    // in process.env from a previous JWT-authenticated session (written by
    // Object.assign(process.env, env) at the end of run()).
    if (provider?.authType === 'none') return false;

    const isSSOProvider = provider?.authType === 'sso';
    const isJWTAuth = env.CODEMIE_AUTH_METHOD === 'jwt';
    const isAzureOpenAIProvider = providerName === 'azure-openai';
    const isProxyEnabled = this.metadata.ssoConfig?.enabled ?? false;

    // Proxy is only for model API authentication/forwarding. Analytics sync can
    // be configured independently and must not force native providers through it.
    return (isSSOProvider || isJWTAuth || isAzureOpenAIProvider) && isProxyEnabled;
  }

  /**
   * Build proxy configuration from environment variables
   */
  private buildProxyConfig(env: NodeJS.ProcessEnv): ProxyConfig {
    // Get and validate target URL
    const targetApiUrl = env.CODEMIE_BASE_URL;
    if (!targetApiUrl) {
      throw new Error('No API URL found for SSO authentication');
    }

    // Parse timeout (seconds → milliseconds, default 0 = unlimited)
    const timeoutSeconds = env.CODEMIE_TIMEOUT ? parseInt(env.CODEMIE_TIMEOUT, 10) : 0;
    const timeoutMs = timeoutSeconds * 1000;

    // Parse profile config from JSON
    let profileConfig: CodeMieConfigOptions | undefined = undefined;
    if (env.CODEMIE_PROFILE_CONFIG) {
      try {
        profileConfig = JSON.parse(env.CODEMIE_PROFILE_CONFIG) as CodeMieConfigOptions;
      } catch (error) {
        logger.warn('[BaseAgentAdapter] Failed to parse profile config:', error);
      }
    }

    // Azure OpenAI bearer profiles keep the token in the profile (or an env var it names); other
    // providers keep their existing source of the token.
    const profileJwtEnvVar = profileConfig?.jwtConfig?.tokenEnvVar;
    const profileJwtToken = env.CODEMIE_PROVIDER !== 'azure-openai'
      ? undefined
      : profileJwtEnvVar
      ? env[profileJwtEnvVar] || profileConfig?.jwtConfig?.token
      : profileConfig?.jwtConfig?.token;

    // Repository and branch are computed once at session start in run() and
    // propagated via env to avoid redundant detectGitBranch() calls
    const repository = env.CODEMIE_REPOSITORY || 'unknown';
    const branch = env.CODEMIE_GIT_BRANCH;

    // Fixed proxy port (e.g., for stable MCP auth URLs across restarts)
    const port = env.CODEMIE_PROXY_PORT ? parseInt(env.CODEMIE_PROXY_PORT, 10) : undefined;

    // An SSO launch's proxy takes that launch's analytics: a per-launch key guards its intake and the destination
    // names where they go. Own fields, never `gatewayKey`: model routes stay open and the key reaches no log line.
    // The owner is filled in by setupProxy(), which can wait for the stored login.
    // SSO launch, stated by the provider's auth type: the provider authenticates by SSO and the launch's auth method
    // is SSO or unset (an SSO provider's default). Any other auth method on that provider gets none, except a JWT
    // launch whose token is in CODEMIE_JWT_TOKEN (below).
    const authMethod = env.CODEMIE_AUTH_METHOD?.trim();
    const provider = env.CODEMIE_PROVIDER ? ProviderRegistry.getProvider(env.CODEMIE_PROVIDER) : undefined;
    const isSsoLaunch = provider?.authType === 'sso' && (!authMethod || authMethod === 'sso');
    // A JWT launch reports with its own token (the proxy forwards with it): the owner is the token's email claim,
    // filled in by setupProxy(). A JWT launch with no token starts no proxy, so it never gets here.
    const isJwtLaunch = env.CODEMIE_PROVIDER !== 'azure-openai' && authMethod === 'jwt' && Boolean(env.CODEMIE_JWT_TOKEN?.trim());
    const sessionAnalytics = !isSsoLaunch && !isJwtLaunch
      ? {}
      : {
          analyticsKey: randomBytes(32).toString('hex'),
          analyticsDestination: {
            project: env.CODEMIE_PROJECT?.trim() ?? '',
            environmentUrl: env.CODEMIE_SYNC_API_URL?.trim() ?? '',
            owner: '',
          },
        };

    return {
      ...sessionAnalytics,
      targetApiUrl,
      port,
      clientType: this.metadata.ssoConfig?.clientType || 'unknown',
      timeout: timeoutMs,
      model: env.CODEMIE_MODEL,
      provider: env.CODEMIE_PROVIDER,
      profile: env.CODEMIE_PROFILE_NAME,
      integrationId: env.CODEMIE_INTEGRATION_ID,
      sessionId: env.CODEMIE_SESSION_ID,
      version: env.CODEMIE_CLI_VERSION,
      profileConfig,
      authMethod: (env.CODEMIE_AUTH_METHOD === 'sso' || env.CODEMIE_AUTH_METHOD === 'jwt') ? env.CODEMIE_AUTH_METHOD : undefined,
      jwtToken: env.CODEMIE_JWT_TOKEN || profileJwtToken || undefined,
      repository,
      branch: branch || undefined,
      project: env.CODEMIE_PROJECT || undefined,
      syncApiUrl: env.CODEMIE_PROVIDER === 'azure-openai' ? undefined : (env.CODEMIE_SYNC_API_URL || undefined),
      syncCodeMieUrl: env.CODEMIE_PROVIDER === 'azure-openai' ? undefined : (env.CODEMIE_URL || undefined),
    };
  }

  /** Resolve routing for in-process fetch and the spawned agent environment. */
  private async primeSystemProxyEnv(env: NodeJS.ProcessEnv): Promise<void> {
    installSystemProxyDispatcher();
    const targetApiUrl = env.CODEMIE_BASE_URL;
    if (!targetApiUrl) return;
    await applySystemProxyEnvironment(targetApiUrl, env);
  }

  /**
   * The login of an SSO launch's analytics, from one lookup of the stored login the proxy forwards with (the sync
   * environment's first, then the target's — the proxy's own order): its signed-in email (the owner) and its API base
   * (the environment). Both empty when there is no login; the owner is empty when it names none. Never throws.
   */
  private async sessionAnalyticsLogin(
    env: NodeJS.ProcessEnv,
    targetApiUrl: string
  ): Promise<{ owner: string; environmentUrl: string }> {
    try {
      const [{ resolveSSOAuthForUrl }, { withVerifiedOwner }, { resolveEmailFromCredentials }] = await Promise.all([
        import('@/providers/plugins/sso/auth/index.js'),
        import('@/providers/core/credential-owner.js'),
        import('@/agents/core/identity-resolver.js'),
      ]);
      const credentials =
        (env.CODEMIE_URL ? await resolveSSOAuthForUrl(env.CODEMIE_URL) : null) ??
        (await resolveSSOAuthForUrl(targetApiUrl));
      if (!credentials) return { owner: '', environmentUrl: '' };
      return {
        // The owner as every other caller reads it: the identity token's claim, else the backend's answer.
        owner: resolveEmailFromCredentials(await withVerifiedOwner(credentials)).trim(),
        environmentUrl: credentials.apiUrl?.trim() ?? '',
      };
    } catch (error) {
      logger.debug(`[BaseAgentAdapter] session analytics login lookup failed: ${error instanceof Error ? error.name : 'error'}`);
      return { owner: '', environmentUrl: '' };
    }
  }

  /**
   * The login of a JWT launch's analytics: the launch's own token, the one its proxy forwards with. The owner is the
   * token's email claim (`resolveEmailFromCredentials` reads the claim of a JWT login; an explicit token is never probed
   * against the backend), the environment the target API the proxy sends to, so the forwarder's endpoint check matches
   * the credential. Both empty when the token names neither an email nor a username. Never throws.
   */
  private async jwtAnalyticsLogin(
    token: string,
    targetApiUrl: string
  ): Promise<{ owner: string; environmentUrl: string }> {
    try {
      const [{ explicitJwtAuth }, { resolveEmailFromCredentials }] = await Promise.all([
        import('@/providers/plugins/sso/auth/index.js'),
        import('@/agents/core/identity-resolver.js'),
      ]);
      const credentials = explicitJwtAuth(token, targetApiUrl);
      return {
        owner: resolveEmailFromCredentials(credentials).trim(),
        environmentUrl: credentials.apiUrl?.trim() ?? '',
      };
    } catch (error) {
      logger.debug(`[BaseAgentAdapter] JWT analytics login lookup failed: ${error instanceof Error ? error.name : 'error'}`);
      return { owner: '', environmentUrl: '' };
    }
  }

  /**
   * Centralized proxy setup
   * Works for ALL agents based on their metadata
   */
  protected async setupProxy(env: NodeJS.ProcessEnv): Promise<void> {
    // Early return if proxy not needed
    if (!this.shouldUseProxy(env)) {
      return;
    }

    try {
      // Build proxy configuration
      const config = this.buildProxyConfig(env);
      // Model requests carry the branch in `X-CodeMie-Branch`: cut to its ticket keys when the launch folder is reduced.
      config.branch = await branchToSend(config.branch, process.cwd());
      if (config.analyticsDestination) {
        // The environment of a launch is the analytics API base of the login the proxy forwards with: the sync API URL
        // when the profile sets one, else that login's apiUrl (an ai-run-sso profile sets only CODEMIE_URL).
        // A JWT launch reports with its own token, so its environment is that token's API base, never a sync URL the
        // token does not forward to.
        const jwtToken = config.authMethod === 'jwt' ? config.jwtToken?.trim() : undefined;
        const login = jwtToken
          ? await this.jwtAnalyticsLogin(jwtToken, config.targetApiUrl)
          : await this.sessionAnalyticsLogin(env, config.targetApiUrl);
        config.analyticsDestination.owner = login.owner;
        if (jwtToken) config.analyticsDestination.environmentUrl = login.environmentUrl;
        else config.analyticsDestination.environmentUrl ||= login.environmentUrl;
        // A destination names an environment and an owner. Without either (no stored login, or one that names no
        // owner) this launch carries no session-proxy destination at all: nothing is recorded under an empty owner
        // that no signed-in proxy would ever match, and the connector / background path keeps the session as before.
        if (!config.analyticsDestination.owner || !config.analyticsDestination.environmentUrl) {
          logger.debug('[BaseAgentAdapter] no login for session analytics; the launch carries no session-proxy destination');
          delete config.analyticsDestination;
          delete config.analyticsKey;
        }
      }

      // Create and start the proxy
      this.proxy = new CodeMieProxy(config);
      const { url } = await this.proxy.start();

      // Preserve the real upstream URL before it's overwritten below: the spawned agent (and
      // the hook process it runs under) only sees the local proxy URL on CODEMIE_BASE_URL from
      // here on, but the analytics-auth-status marker is keyed to this original target URL
      // (SSOSessionExpiryPlugin writes `targetApiUrl` from this same `config.targetApiUrl`) —
      // without it, the hook's auth gate can never match the marker for an SSO profile
      // (PR #661 review).
      env.CODEMIE_TARGET_API_URL = config.targetApiUrl;

      // Update environment with proxy URL
      env.CODEMIE_BASE_URL = url;
      env.CODEMIE_API_KEY = 'proxy-handled';

      // The single place a launch learns its session proxy's analytics intake (SSO launches, and JWT launches whose
      // token names an owner): the hook path and the agent-specific launchers read these, and add nothing but their own
      // variables afterwards.
      if (config.analyticsKey && config.analyticsDestination) {
        // An off marker inherited from the parent shell (a JWT launch whose token names no email or username) would
        // win over this launch's own intake.
        delete env.CODEMIE_SESSION_ANALYTICS_OFF;
        env.CODEMIE_SESSION_ANALYTICS_URL = url;
        env.CODEMIE_SESSION_ANALYTICS_KEY = config.analyticsKey;
        env.CODEMIE_SESSION_ANALYTICS_OWNER = config.analyticsDestination.owner;
        // The hook process records the same environment; CODEMIE_SYNC_API_URL stays as the profile set it (session sync
        // reads it).
        env.CODEMIE_SESSION_ANALYTICS_ENV_URL = config.analyticsDestination.environmentUrl;
      } else if (env.CODEMIE_AUTH_METHOD === 'jwt') {
        // A JWT launch with no owner to report analytics as (its token names no email or username, or the token is only
        // in the credential store, which buildProxyConfig does not read): the marker stops every hook of this launch
        // (the connector's included) from sending, and the user is told once. Session sync is untouched.
        env.CODEMIE_SESSION_ANALYTICS_OFF = 'jwt';
        // On stderr, never stdout (which may be a protocol or a parsed stream), and not at all for a silent launch
        // (the ACP variants, whose streams are the protocol's).
        // The two causes get their own message: a token that was never read has no claims to check.
        if (!this.metadata.silentMode) {
          const reason = env.CODEMIE_JWT_TOKEN?.trim()
            ? 'no email or username could be read from the launch\'s JWT'
            : 'the launch\'s JWT is not in CODEMIE_JWT_TOKEN (pass --jwt-token or set CODEMIE_JWT_TOKEN to report them)';
          process.stderr.write(
            `${chalk.yellow(`Analytics for this session are not reported: ${reason}. Session sync is unchanged.`)}\n`
          );
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Proxy setup failed: ${errorMessage}`);
    }
  }

  /**
   * Extract agent config from environment
   */
  private extractConfig(env: NodeJS.ProcessEnv): AgentConfig {
    return {
      agent: this.metadata.name,               // Add: from metadata
      agentDisplayName: this.metadata.displayName, // Add: from metadata
      provider: env.CODEMIE_PROVIDER,
      model: env.CODEMIE_MODEL,
      baseUrl: env.CODEMIE_BASE_URL,
      apiKey: env.CODEMIE_API_KEY,
      timeout: env.CODEMIE_TIMEOUT ? parseInt(env.CODEMIE_TIMEOUT, 10) : undefined,
      profileName: env.CODEMIE_PROFILE_NAME
    };
  }

  /**
   * Transform CODEMIE_* environment variables to agent-specific format
   * based on agent's envMapping metadata.
   *
   * This is called automatically before lifecycle.beforeRun hook.
   * Agents can still override this in their lifecycle hooks for custom logic.
   *
   * IMPORTANT: Clears existing agent-specific vars first to prevent
   * contamination from previous shell sessions.
   */
  protected transformEnvVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const { envMapping } = this.metadata;

    if (!envMapping) {
      return env;
    }

    // Step 1: Clear all agent-specific env vars first to prevent contamination
    // from previous shell sessions
    if (envMapping.baseUrl) {
      for (const envVar of envMapping.baseUrl) {
        delete env[envVar];
      }
    }
    if (envMapping.apiKey) {
      for (const envVar of envMapping.apiKey) {
        delete env[envVar];
      }
    }
    if (envMapping.model) {
      for (const envVar of envMapping.model) {
        delete env[envVar];
      }
    }
    if (envMapping.haikuModel) {
      for (const envVar of envMapping.haikuModel) {
        delete env[envVar];
      }
    }
    if (envMapping.sonnetModel) {
      for (const envVar of envMapping.sonnetModel) {
        delete env[envVar];
      }
    }
    if (envMapping.opusModel) {
      for (const envVar of envMapping.opusModel) {
        delete env[envVar];
      }
    }
    if (envMapping.subagentDefaultModel) {
      for (const envVar of envMapping.subagentDefaultModel) {
        delete env[envVar];
      }
    }

    // Step 2: Set new values from CODEMIE_* vars
    // Transform base URL
    if (env.CODEMIE_BASE_URL && envMapping.baseUrl) {
      for (const envVar of envMapping.baseUrl) {
        env[envVar] = env.CODEMIE_BASE_URL;
      }
    }

    // Transform API key
    if (env.CODEMIE_API_KEY && envMapping.apiKey) {
      for (const envVar of envMapping.apiKey) {
        env[envVar] = env.CODEMIE_API_KEY;
      }
    }

    // Transform model
    if (env.CODEMIE_MODEL && envMapping.model) {
      for (const envVar of envMapping.model) {
        env[envVar] = env.CODEMIE_MODEL;
      }
    }

    // Pin the subagent default tier — but only when doing so cannot change what
    // `model: inherit` resolves to.
    //
    // Upstream Claude Code reads CLAUDE_CODE_SUBAGENT_MODEL *before* both the agent's
    // frontmatter `model` and the Agent tool's `model` parameter, and a value other than the
    // literal "inherit" short-circuits every later branch. `inherit` is the default for
    // subagents that declare no model at all, so an unconditional pin silently forces every
    // subagent onto the pinned tier even when the session runs a completely different model
    // (a router alias such as `claude-smart-router`, for example).
    //
    // Pinning is still needed on tenants with no distinct sonnet tier: an explicit
    // `model: "sonnet"` would otherwise resolve to the upstream built-in sonnet ID, which
    // such a tenant cannot serve. So pin when the fallback already *is* the session model —
    // the common single-tier case, where the pin is a no-op for `inherit` — and skip it
    // otherwise, letting `inherit` follow the session model as declared (EPMCDME-14355).
    const pinSubagentDefault = (fallbackModel: string, tierLabel: string): void => {
      if (!envMapping.subagentDefaultModel?.length) return;
      if (env.CODEMIE_MODEL && env.CODEMIE_MODEL !== fallbackModel) {
        logger.debug(
          `[${this.metadata.name}] Session model differs from the only provisioned subagent tier ` +
            `(${tierLabel}); leaving the subagent default unpinned so agents declaring ` +
            `\`model: inherit\` follow the session model. Subagents that explicitly request an ` +
            `unprovisioned tier may fail.`
        );
        return;
      }
      for (const envVar of envMapping.subagentDefaultModel) {
        env[envVar] = fallbackModel;
      }
    };

    // Transform model tiers (haiku/sonnet/opus)
    // Note: All tier vars were already cleared in Step 1 above
    if (env.CODEMIE_HAIKU_MODEL && envMapping.haikuModel) {
      for (const envVar of envMapping.haikuModel) {
        env[envVar] = env.CODEMIE_HAIKU_MODEL;
      }
    }
    if (env.CODEMIE_SONNET_MODEL && env.CODEMIE_SONNET_MODEL !== env.CODEMIE_HAIKU_MODEL && envMapping.sonnetModel) {
      // Distinct sonnet tier — map to all target vars normally.
      // envMapping.subagentDefaultModel is intentionally NOT touched here: when sonnet is
      // provisioned the upstream binary already picks ANTHROPIC_DEFAULT_SONNET_MODEL as the
      // subagent default, and setting CLAUDE_CODE_SUBAGENT_MODEL would override the per-
      // subagent `model` parameter from the Agent tool (EPMCDME-14355).
      for (const envVar of envMapping.sonnetModel) {
        env[envVar] = env.CODEMIE_SONNET_MODEL;
      }
    } else if ((!env.CODEMIE_SONNET_MODEL || env.CODEMIE_SONNET_MODEL === env.CODEMIE_HAIKU_MODEL) && env.CODEMIE_OPUS_MODEL) {
      // No distinct sonnet tier, opus provisioned: route subagent default to opus so the
      // upstream binary does not try an unavailable sonnet-tier model for subagent tasks.
      // ANTHROPIC_DEFAULT_SONNET_MODEL is intentionally left unset to prevent duplicate-ID
      // display in /model (EPMCDME-12779).
      pinSubagentDefault(env.CODEMIE_OPUS_MODEL, 'opus');
    } else if ((!env.CODEMIE_SONNET_MODEL || env.CODEMIE_SONNET_MODEL === env.CODEMIE_HAIKU_MODEL) && !env.CODEMIE_OPUS_MODEL && env.CODEMIE_HAIKU_MODEL) {
      // Haiku-only tenant: route subagent default to haiku so the upstream binary does not
      // try an unavailable sonnet-tier model. ANTHROPIC_DEFAULT_SONNET_MODEL is intentionally
      // left unset to prevent duplicate-ID display in /model (EPMCDME-12779).
      pinSubagentDefault(env.CODEMIE_HAIKU_MODEL, 'haiku');
    }
    if (env.CODEMIE_OPUS_MODEL && envMapping.opusModel) {
      for (const envVar of envMapping.opusModel) {
        env[envVar] = env.CODEMIE_OPUS_MODEL;
      }
    }

    return env;
  }

  // ==========================================
  // Lifecycle Helper Utilities
  // ==========================================

  /**
   * Resolve path relative to agent's data directory
   * Uses metadata.dataPaths.home as base
   *
   * Cross-platform: works on Windows/Linux/Mac
   *
   * @param segments - Path segments to join (relative to home)
   * @returns Absolute path in agent's data directory
   *
   * @example
   * // For Gemini with metadata.dataPaths.home = '.gemini'
   * this.resolveDataPath('settings.json')
   * // Returns: /Users/john/.gemini/settings.json (Mac)
   * // Returns: C:\Users\john\.gemini\settings.json (Windows)
   *
   * @example
   * // Multiple segments
   * this.resolveDataPath('tmp', 'cache')
   * // Returns: /Users/john/.gemini/tmp/cache
   */
  protected resolveDataPath(...segments: string[]): string {
    if (!this.metadata.dataPaths?.home) {
      throw new Error(`${this.displayName}: metadata.dataPaths.home is not defined`);
    }

    const home = resolveHomeDir(this.metadata.dataPaths.home);
    return segments.length > 0 ? join(home, ...segments) : home;
  }

  /**
   * Ensure a directory exists, creating it recursively if needed
   * Cross-platform directory creation with proper error handling
   *
   * @param dirPath - Absolute path to directory
   *
   * @example
   * await this.ensureDirectory(this.resolveDataPath())
   * // Creates ~/.gemini if it doesn't exist
   *
   * @example
   * await this.ensureDirectory(this.resolveDataPath('tmp', 'cache'))
   * // Creates ~/.gemini/tmp/cache recursively
   */
  protected async ensureDirectory(dirPath: string): Promise<void> {
    if (!existsSync(dirPath)) {
      await mkdir(dirPath, { recursive: true });
      logger.debug(`[${this.displayName}] Created directory: ${dirPath}`);
    }
  }

  /**
   * Deep merge two objects
   * Adds new fields from source to target, preserves existing values in target
   *
   * @param target - Existing object
   * @param source - Default/new fields to merge
   * @returns Merged object
   *
   * Rules:
   * - If key doesn't exist in target → add it from source
   * - If key exists and both values are objects → recursively merge
   * - If key exists and value is not an object → keep target value (preserve user data)
   */
  private deepMerge(
    target: Record<string, unknown>,
    source: Record<string, unknown>
  ): Record<string, unknown> {
    const result = { ...target };

    for (const key in source) {
      if (!(key in result)) {
        // Key doesn't exist in target → add it from source
        result[key] = source[key];
      } else if (
        typeof result[key] === 'object' &&
        result[key] !== null &&
        !Array.isArray(result[key]) &&
        typeof source[key] === 'object' &&
        source[key] !== null &&
        !Array.isArray(source[key])
      ) {
        // Both are objects (not arrays, not null) → recursive merge
        result[key] = this.deepMerge(
          result[key] as Record<string, unknown>,
          source[key] as Record<string, unknown>
        );
      }
      // Else: key exists → keep existing value (preserve user customization)
    }

    return result;
  }

  /**
   * Ensure a JSON file exists with default content
   * Creates file with proper formatting (2-space indent) if it doesn't exist
   * Updates existing file by merging new fields without overwriting existing values
   *
   * @param filePath - Absolute path to file
   * @param defaultContent - Default content as JavaScript object
   *
   * @example
   * await this.ensureJsonFile(
   *   this.resolveDataPath('settings.json'),
   *   { security: { auth: { selectedType: 'api-key' } } }
   * )
   * // Creates ~/.gemini/settings.json if missing
   * // Or updates existing file by adding missing fields
   */
  protected async ensureJsonFile(
    filePath: string,
    defaultContent: Record<string, unknown>
  ): Promise<void> {
    if (!existsSync(filePath)) {
      // File doesn't exist → create new file with default content
      const content = JSON.stringify(defaultContent, null, 2);
      await writeFile(filePath, content, 'utf-8');
      logger.debug(`[${this.displayName}] Created file: ${filePath}`);
    } else {
      // File exists → merge new fields with existing content
      try {
        const { readFile } = await import('fs/promises');
        const existingRaw = await readFile(filePath, 'utf-8');
        const existingContent = JSON.parse(existingRaw) as Record<string, unknown>;

        // Deep merge: add new fields, preserve existing values
        const merged = this.deepMerge(existingContent, defaultContent);

        // Only write if there are changes
        const existingJson = JSON.stringify(existingContent);
        const mergedJson = JSON.stringify(merged);

        if (mergedJson !== existingJson) {
          const content = JSON.stringify(merged, null, 2);
          await writeFile(filePath, content, 'utf-8');
          logger.debug(`[${this.displayName}] Updated file with new fields: ${filePath}`);
        } else {
          logger.debug(`[${this.displayName}] File up to date: ${filePath}`);
        }
      } catch (error) {
        // If file is corrupted or can't be read, log warning and overwrite with defaults
        logger.warn(`[${this.displayName}] Failed to merge ${filePath}, overwriting with defaults:`, error);
        const content = JSON.stringify(defaultContent, null, 2);
        await writeFile(filePath, content, 'utf-8');
        logger.debug(`[${this.displayName}] Overwrote corrupted file: ${filePath}`);
      }
    }
  }
}
