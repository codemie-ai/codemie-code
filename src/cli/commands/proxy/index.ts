import { Command, Option } from 'commander';
import chalk from 'chalk';
import {
  checkStatus,
  readDaemonStatus,
  readState,
  stopDaemon,
} from './daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { printNext } from '../../related-commands.js';
import { startProxy, type ProxyStartOptions } from './start.js';
import { restartProxy } from './restart.js';
import { backgroundCollection } from '../shared/analytics-collection/resolve.js';
import { disconnectTargets } from './disconnect-orchestrator.js';
import { disconnectAll } from './disconnect-all.js';
import { resetMcpAuth, RESET_NEXT_STEPS } from './reset-mcp-auth-orchestrator.js';
import { createProxyAnalyticsCommand } from './analytics-command.js';
import { createProxyDoctorCommand } from './doctor/command.js';
import { createProxyClientsCommand } from './clients-command.js';
import { composeProxyDoctor } from './doctor/compose.js';
import { buildRunningStatusJson, buildStoppedStatusJson } from './status-json.js';
import { printLocalFindings, printLocalSections } from './doctor/destination-sections.js';
import { analyticsProjectSections, printAnalyticsProjectSections } from './analytics-project-report.js';
import { printDesktopInspection } from './inspect-desktop.js';
import {
  ANALYTICS_AGGREGATES,
  type AggregateId,
  type AnalyticsAggregate,
} from './analytics-clients.js';
import {
  DEFAULT_DAEMON_PORT,
  printProxyError,
  connectTargets,
  type ConnectTargets,
} from './connect-orchestrator.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import type { AllowlistScope } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { renderHint } from '@/utils/hint.js';
import {
  DEPRECATION_REMOVE_ON,
  deprecate,
  deprecatedCommand,
  deprecatedOption,
  removedCommand,
  type DeprecationEntry,
} from '../../deprecation.js';

const DEFAULT_DESKTOP_INSPECT_LIMIT = 5;

/** How `proxy status` prints the gateway key unless `--show-key` is given (output hygiene, not a secret). */
const MASKED_KEY = '****';

const STATUS_DEEP_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy status --deep',
  replacement: 'codemie proxy doctor',
  removeOn: DEPRECATION_REMOVE_ON,
};

const INSPECT_DESKTOP_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy inspect desktop',
  replacement: 'codemie proxy doctor --verbose',
  removeOn: DEPRECATION_REMOVE_ON,
};

const CONNECT_FORCE_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy connect --force',
  replacement:
    'codemie proxy connect --overwrite to replace client config CodeMie did not write, ' +
    'and codemie proxy restart to restart the daemon,',
  removeOn: DEPRECATION_REMOVE_ON,
};

const CONNECT_SILENT_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy connect --silent',
  replacement: 'codemie proxy connect --yes',
  removeOn: DEPRECATION_REMOVE_ON,
};

const CLAUDE_OTLP_CONNECT = 'codemie proxy connect --claude-otlp (it also connects Claude Desktop and the VS Code Claude Code extension)';
const COPILOT_OTLP_CONNECT = 'codemie proxy connect --copilot-otlp (it connects both Copilot Chat and Copilot CLI)';
const CLAUDE_OTLP_DISCONNECT = 'codemie proxy disconnect --claude-otlp (it also removes the proxy route of Claude Desktop and the VS Code Claude Code extension)';
const COPILOT_OTLP_DISCONNECT = 'codemie proxy disconnect --copilot-otlp (it disconnects both Copilot Chat and Copilot CLI)';

/** A per-connector analytics flag of `proxy connect` / `proxy disconnect`, deprecated for its vendor flag. */
interface ConnectorFlagDeprecation {
  flag: string;
  /** The parsed option name (`claudeCodeOtlp`, …). */
  option: 'claudeCodeOtlp' | 'copilotChatOtlp' | 'copilotCliOtlp';
  entry: DeprecationEntry;
  description: string;
}

function connectorFlagDeprecation(
  sub: 'connect' | 'disconnect',
  agentName: string,
  option: ConnectorFlagDeprecation['option'],
  replacement: string,
  description: string
): ConnectorFlagDeprecation {
  const flag = `--${agentName}`;
  return {
    flag,
    option,
    entry: { kind: 'deprecated', old: `codemie proxy ${sub} ${flag}`, replacement, removeOn: DEPRECATION_REMOVE_ON },
    description,
  };
}

const CONNECT_CONNECTOR_FLAGS: readonly ConnectorFlagDeprecation[] = [
  connectorFlagDeprecation('connect', CLAUDE_CODE_OTLP_AGENT_NAME, 'claudeCodeOtlp', CLAUDE_OTLP_CONNECT,
    'Configure Claude Code analytics hooks and OTLP settings'),
  connectorFlagDeprecation('connect', COPILOT_CHAT_OTLP_AGENT_NAME, 'copilotChatOtlp', COPILOT_OTLP_CONNECT,
    'Configure VS Code Copilot Chat analytics (hooks-only, no OTel; Stable/default profile)'),
  connectorFlagDeprecation('connect', COPILOT_CLI_OTLP_AGENT_NAME, 'copilotCliOtlp', COPILOT_OTLP_CONNECT,
    'Configure native GitHub Copilot CLI analytics (hooks-only, no OTel)'),
];

const DISCONNECT_CONNECTOR_FLAGS: readonly ConnectorFlagDeprecation[] = [
  connectorFlagDeprecation('disconnect', CLAUDE_CODE_OTLP_AGENT_NAME, 'claudeCodeOtlp', CLAUDE_OTLP_DISCONNECT,
    'Remove Claude Code analytics hooks, OTLP settings and project allowlist'),
  connectorFlagDeprecation('disconnect', COPILOT_CHAT_OTLP_AGENT_NAME, 'copilotChatOtlp', COPILOT_OTLP_DISCONNECT,
    'Remove Copilot Chat analytics hook file, settings entry and project scope'),
  connectorFlagDeprecation('disconnect', COPILOT_CLI_OTLP_AGENT_NAME, 'copilotCliOtlp', COPILOT_OTLP_DISCONNECT,
    'Remove Copilot CLI analytics hook file and project scope'),
];

/** Adds the deprecated per-connector flags, hidden from help; they keep working until their removal. */
function addConnectorFlags(command: Command, flags: readonly ConnectorFlagDeprecation[]): Command {
  for (const { entry, flag, description } of flags) command.addOption(deprecatedOption(entry, flag, description));
  return command;
}

/** One notice per deprecated per-connector flag typed; a vendor flag that implies the option prints none. */
function deprecateConnectorFlags(command: Command, flags: readonly ConnectorFlagDeprecation[]): void {
  for (const { option, entry } of flags) {
    if (command.getOptionValueSource(option) === 'cli') deprecate(entry);
  }
}

const CONNECT_DESKTOP_REMOVAL: DeprecationEntry = {
  kind: 'removed',
  old: 'codemie proxy connect desktop',
  replacement: 'codemie proxy connect --claude-desktop',
  dropOn: DEPRECATION_REMOVE_ON,
};

const CONNECT_VSCODE_REMOVAL: DeprecationEntry = {
  kind: 'removed',
  old: 'codemie proxy connect vscode',
  replacement: 'codemie proxy connect --vscode',
  dropOn: DEPRECATION_REMOVE_ON,
};

interface StatusOptions {
  json?: boolean;
  showKey?: boolean;
  deep?: boolean;
}

function formatUptime(uptimeSec: number): string {
  if (uptimeSec < 60) return `${uptimeSec}s`;
  if (uptimeSec < 3600) return `${Math.floor(uptimeSec / 60)}m ${uptimeSec % 60}s`;
  return `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`;
}

type AggregateOptions = Partial<Record<AnalyticsAggregate['option'], boolean>>;

interface UnifiedConnectOptions extends AggregateOptions {
  claudeCodeOtlp?: boolean;
  copilotChatOtlp?: boolean;
  copilotCliOtlp?: boolean;
  claudeDesktop?: boolean;
  codexDesktop?: boolean;
  force?: boolean;
  includePersonalSubscriptions?: boolean;
  insiders?: boolean;
  model?: string;
  omp?: boolean;
  overwrite?: boolean;
  profile?: string;
  scope?: AllowlistScope;
  silent?: boolean;
  verbose?: boolean;
  vscode?: boolean;
  vscodeClaudeCode?: boolean;
  yes?: boolean;
  credentialLess?: boolean;
  ingestUrl?: string;
  receiverAssignsOwner?: boolean;
  project?: string;
  consent?: string;
  ingestHeader?: string[];
  flushIntervalSeconds?: string;
}

/** The `Next:` outcome of a connect: an analytics connector wins, then Claude Desktop; otherwise the default. */
function connectOutcome(opts: UnifiedConnectOptions): string | undefined {
  if (opts.claudeCodeOtlp || opts.copilotChatOtlp || opts.copilotCliOtlp) return 'analytics';
  if (opts.claudeDesktop) return 'claude-desktop';
  return undefined;
}

const AGGREGATE_FLAGS = ANALYTICS_AGGREGATES.map((aggregate) => aggregate.flag);

/** One option per analytics aggregate; each sets its member options. */
function addAggregateOptions(command: Command, description: 'connectDescription' | 'disconnectDescription'): Command {
  for (const aggregate of ANALYTICS_AGGREGATES) {
    const members = Object.fromEntries(aggregate.members.map((member) => [member, true]));
    command.addOption(new Option(aggregate.flag, aggregate[description]).implies(members));
  }
  return command;
}

function aggregatesGiven(opts: AggregateOptions): AggregateId[] {
  return ANALYTICS_AGGREGATES.filter((aggregate) => opts[aggregate.option]).map((aggregate) => aggregate.id);
}

/** The connect targets the flags of a `proxy connect` ask for. */
function connectTargetsOf(opts: UnifiedConnectOptions): ConnectTargets {
  return {
    claudeCodeOtlp: Boolean(opts.claudeCodeOtlp),
    copilotChatOtlp: Boolean(opts.copilotChatOtlp),
    copilotCliOtlp: Boolean(opts.copilotCliOtlp),
    claudeDesktop: Boolean(opts.claudeDesktop),
    vscode: Boolean(opts.vscode),
    vscodeClaudeCode: Boolean(opts.vscodeClaudeCode),
    codexDesktop: Boolean(opts.codexDesktop),
    omp: Boolean(opts.omp),
  };
}

export function createProxyCommand(): Command {
  const proxy = new Command('proxy');
  proxy
    .description('Manage the CodeMie local gateway proxy daemon')
    .addHelpText('after', `\nAfter 'reset-mcp-auth':\n${RESET_NEXT_STEPS}`);

  // ── proxy start ─────────────────────────────────────────────────────────────
  proxy
    .command('start')
    .description('Start the background proxy daemon')
    .option('--port <port>', `Fixed port to listen on (default: the port the clients were connected with, else ${DEFAULT_DAEMON_PORT})`)
    .option('--profile <name>', 'Profile whose credentials to use')
    .option('--yes', 'Replace the local folder with the profile\'s project without asking')
    .action(async (opts: ProxyStartOptions) => {
      try {
        const { daemon } = await backgroundCollection();
        if (daemon && opts.profile === undefined) await daemon.start(opts);
        else await startProxy(opts);
        printNext('proxy start');
      } catch (error) {
        printProxyError(error, 'Failed to start proxy');
      }
    });

  // ── proxy stop ──────────────────────────────────────────────────────────────
  proxy
    .command('stop')
    .description('Stop the background proxy daemon')
    .action(async () => {
      try {
        const stopped = await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
          const { running } = await checkStatus();
          if (running) await stopDaemon();
          return running;
        });
        console.log(stopped ? chalk.green('✓ Proxy stopped') : 'Proxy is not running.');
        printNext('proxy stop');
      } catch (error) {
        printProxyError(error, 'Failed to stop proxy');
      }
    });

  // ── proxy restart ───────────────────────────────────────────────────────────
  proxy
    .command('restart')
    .description('Restart the background proxy daemon, preserving its identity')
    .option('--profile <name>', 'Profile whose credentials to use (default: the running daemon\'s)')
    .option('--yes', 'Replace the local folder with the profile\'s project without asking')
    .action(async (opts: { profile?: string; yes?: boolean }) => {
      try {
        const { daemon } = await backgroundCollection();
        if (daemon && opts.profile === undefined) await daemon.restart();
        else await restartProxy(opts);
        printNext('proxy restart');
      } catch (error) {
        printProxyError(error, 'Failed to restart proxy');
      }
    });

  // ── proxy status ─────────────────────────────────────────────────────────────
  proxy
    .command('status')
    .description('Show proxy daemon status')
    .option('--json', 'Emit status as JSON instead of formatted output (for scripts, the stable contract is `codemie analytics health --json`, see docs/ANALYTICS-HEALTH.md)')
    .option('--show-key', 'Show the gateway key in full instead of masked')
    .addOption(deprecatedOption(STATUS_DEEP_DEPRECATION, '--deep', 'Also verify upstream/auth reachability (slower)'))
    .action(async (opts: StatusOptions) => {
      if (opts.deep) {
        deprecate(STATUS_DEEP_DEPRECATION, { json: opts.json });
      }
      const { running, state } = await readDaemonStatus();
      if (!running || !state) {
        if (opts.json) {
          console.log(JSON.stringify(await buildStoppedStatusJson(), null, 2));
        } else {
          console.log('Status: stopped');
          if (!(await printLocalFindings('  '))) {
            printAnalyticsProjectSections(await analyticsProjectSections(), '  ');
          }
        }
        printNext('proxy status', 'stopped', { json: opts.json });
        return;
      }

      const uptimeSec = Math.floor((Date.now() - new Date(state.startedAt).getTime()) / 1000);
      const deep = Boolean(opts.deep);
      // `--deep` keeps its old meaning during the deprecation: the composition runs the authenticated check.
      const report = await composeProxyDoctor({ authProbe: deep, verbose: false });
      const failed = (ids: string[]): boolean =>
        report.sections.some((section) => ids.includes(section.id) && section.status === 'error');
      const healthy = !failed(['daemon']) && !(deep && failed(['auth', 'upstream']));
      const issues = report.sections.some((section) => section.status === 'warn' || section.status === 'error');
      const key = opts.showKey ? state.gatewayKey : MASKED_KEY;

      if (opts.json) {
        console.log(JSON.stringify(await buildRunningStatusJson({ healthy, state, apiKey: key, uptimeSec }), null, 2));
        return;
      }

      const upstreamOk = report.sections.some((section) => section.id === 'upstream' && section.status === 'ok');
      console.log(healthy
        ? `Status:  ${chalk.green(deep && upstreamOk ? 'running, healthy (upstream OK)' : 'running, healthy')}`
        : `Status:  ${chalk.yellow('running but UNHEALTHY')}`);
      console.log(`  URL:     ${state.url}`);
      console.log(`  Port:    ${state.port}`);
      console.log(`  API Key: ${key}`);
      console.log(`  Client keys: ${key}.<client> — written by codemie proxy connect`);
      // The composition above already ran the findings: printed, not computed again. On a machine of the local folder
      // its rows stand in place of the profile and project, which a local daemon has none of.
      if (!(await printLocalSections(report.sections, '  '))) {
        console.log(`  Profile: ${state.profile}`);
        if (state.project) {
          console.log(`  Project: ${state.project}`);
        }
        printAnalyticsProjectSections(report.sections, '  ');
      }
      console.log(`  Version: ${state.version ?? 'older CLI'}`);
      console.log(`  Uptime:  ${formatUptime(uptimeSec)}`);
      if (issues) {
        console.log(chalk.yellow(renderHint({ reason: 'Issues found', command: 'codemie proxy doctor' })));
      }
    });

  // ── proxy connect ────────────────────────────────────────────────────────────
  const connect = new Command('connect');
  connect.description('Configure clients to use the local CodeMie proxy');

  addAggregateOptions(connect, 'connectDescription')
    .option('--claude-desktop', 'Route Claude Desktop\'s model requests through the proxy and write its MCP servers config')
    .option('--vscode', 'Configure VS Code Copilot Chat models — BYOK (writes chatLanguageModels.json)')
    .option('--vscode-claude-code', 'Route the VS Code Claude Code extension through the proxy (writes settings.json: ANTHROPIC_BASE_URL/token)')
    .option('--codex-desktop', 'Configure the Codex desktop app (writes ~/.codex/config.toml)')
    .option('--model <slug>', 'Pin a specific model for --codex-desktop (default: best available)')
    .option('--omp', 'Configure oh-my-pi with the live CodeMie model catalog (installs ~/.omp/agent/extensions/codemie-models.js)')
    .option('--profile <name>', 'Profile whose credentials to use')
    .option('--overwrite', 'Replace client config CodeMie did not write (another Codex provider, a foreign oh-my-pi extension, conflicting Claude Code settings, an invalid project list)')
    .addOption(deprecatedOption(CONNECT_FORCE_DEPRECATION, '--force', 'Same as --overwrite plus a daemon restart (codemie proxy restart)'))
    .option('--verbose', 'Show detailed connection info (URLs, config paths) for debugging')
    .option('--insiders', 'Target VS Code Insiders (applies to --vscode / --vscode-claude-code)');
  addConnectorFlags(connect, CONNECT_CONNECTOR_FLAGS)
    .addOption(
      new Option(
        '--scope <scope>',
        `Tracking scope for ${AGGREGATE_FLAGS.join(' / ')}: "user" (default) tracks all projects and resets the project list; "project" adds the current project and preserves others. With ${AGGREGATE_FLAGS.join(' or ')} and no --scope, an existing project list is kept.`,
      )
      .choices(['user', 'project']),
    )
    .option(
      '--yes',
      `Skip the confirmation prompts (required when non-interactive; applies to ${AGGREGATE_FLAGS.join(' / ')}); replaces the local folder with the project without asking`,
    )
    .addOption(deprecatedOption(CONNECT_SILENT_DEPRECATION, '--silent', 'Same as --yes'))
    .option(
      '--include-personal-subscriptions',
      'With --claude-otlp: also send analytics from personal Claude subscriptions: one answer for the project of the background destination, valid in every folder (a stored "no" stands). Without it, an interactive connect asks once (not with --yes).',
    )
    .option('--credential-less', 'With --claude-otlp --yes --ingest-url: collect without a CodeMie login, sending no login, owner or project headers (the session id is sent: the receiver requires it) except those given with --ingest-header')
    .option('--ingest-url <url>', 'With --credential-less: the base URL every analytics stream and the classification policy go to')
    .option(
      '--ingest-header <header>',
      'With --credential-less --ingest-url: an extra static request header "<Name>: <value>" sent on every request to the ingest URL (repeatable). Stored in the ingest record; only its name is ever shown. Cookie, Set-Cookie, Host, Content-Length and Transfer-Encoding are refused.',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option('--receiver-assigns-owner', 'With --credential-less: send without the local owner stamp; the receiver assigns the owner')
    .option('--project <name>', 'With --credential-less: track this folder as that project; without it nothing is collected')
    .option('--consent <yes|no>', 'With --credential-less: the work-consent answer, recorded without a prompt')
    .option('--flush-interval-seconds <seconds>', 'With --credential-less --ingest-url: how often the ingest daemon flushes spooled analytics, in seconds (5 to 3600)')
    .action(async (opts: UnifiedConnectOptions) => {
      if (opts.force) deprecate(CONNECT_FORCE_DEPRECATION);
      if (opts.silent) deprecate(CONNECT_SILENT_DEPRECATION);
      deprecateConnectorFlags(connect, CONNECT_CONNECTOR_FLAGS);
      await connectTargets({
        targets: connectTargetsOf(opts),
        profile: opts.profile,
        insiders: Boolean(opts.insiders),
        // `--force` keeps both meanings during its deprecation period.
        restartDaemon: Boolean(opts.force),
        overwrite: Boolean(opts.overwrite || opts.force),
        verbose: Boolean(opts.verbose),
        model: opts.model,
        // Left undefined when omitted: the orchestrator coalesces it, and an aggregate's member then keeps its project list.
        scope: opts.scope,
        yes: Boolean(opts.yes || opts.silent),
        includePersonalSubscriptions: Boolean(opts.includePersonalSubscriptions),
        aggregates: aggregatesGiven(opts),
        ingest: {
          credentialLess: Boolean(opts.credentialLess),
          ingestUrl: opts.ingestUrl,
          receiverAssignsOwner: Boolean(opts.receiverAssignsOwner),
          project: opts.project,
          consent: opts.consent,
          ingestHeaders: opts.ingestHeader,
          flushIntervalSeconds: opts.flushIntervalSeconds,
        },
        // `--claude-otlp` implies both flags (source `implied`); only a typed flag routes its client unconditionally.
        explicitRoutes: {
          claudeDesktop: connect.getOptionValueSource('claudeDesktop') === 'cli',
          vscodeClaudeCode: connect.getOptionValueSource('vscodeClaudeCode') === 'cli',
        },
      });
      printNext('proxy connect', connectOutcome(opts));
    });

  const disconnect = proxy.command('disconnect').description('Remove CodeMie proxy configuration from a client');
  addAggregateOptions(disconnect, 'disconnectDescription')
    .option('--claude-desktop', 'Remove the CodeMie gateway config and managed MCP servers from Claude Desktop')
    .option('--vscode', 'Remove the CodeMie provider from VS Code BYOK (chatLanguageModels.json); your own models stay')
    .option('--vscode-claude-code', 'Remove the CodeMie ANTHROPIC_BASE_URL/token from the VS Code Claude Code extension settings.json')
    .option('--insiders', 'Target VS Code Insiders (applies to --vscode / --vscode-claude-code)')
    .option('--codex-desktop', 'Remove the CodeMie block from ~/.codex/config.toml')
    .option('--omp', 'Remove the CodeMie model catalog extension from oh-my-pi')
    .option('--all', 'Disconnect every connected client and analytics connector (see `codemie proxy clients`)')
    .option('--yes', 'With --claude-otlp, remove the listed apps\' CodeMie proxy route without asking');
  addConnectorFlags(disconnect, DISCONNECT_CONNECTOR_FLAGS)
    .addOption(
      new Option(
        '--scope <scope>',
        `Tracking scope for ${AGGREGATE_FLAGS.join(' / ')}: "user" (default) removes all CodeMie wiring; "project" removes only the current project from the tracked list`,
      )
      .choices(['user', 'project']),
    )
    .action(async (opts: AggregateOptions & {
      claudeCodeOtlp?: boolean;
      copilotChatOtlp?: boolean;
      copilotCliOtlp?: boolean;
      claudeDesktop?: boolean;
      vscodeClaudeCode?: boolean;
      vscode?: boolean;
      codexDesktop?: boolean;
      omp?: boolean;
      all?: boolean;
      insiders?: boolean;
      scope?: 'user' | 'project';
      yes?: boolean;
    }) => {
      deprecateConnectorFlags(disconnect, DISCONNECT_CONNECTOR_FLAGS);
      if (opts.all) {
        if (opts.scope) {
          console.log(chalk.yellow('Note: --scope has no effect with --all (every connector is disconnected at user scope).'));
        }
        await disconnectAll();
        printNext('proxy disconnect', 'all');
        return;
      }
      await disconnectTargets({
        targets: {
          claudeCodeOtlp: Boolean(opts.claudeCodeOtlp),
          copilotChatOtlp: Boolean(opts.copilotChatOtlp),
          copilotCliOtlp: Boolean(opts.copilotCliOtlp),
          claudeDesktop: Boolean(opts.claudeDesktop),
          vscodeClaudeCode: Boolean(opts.vscodeClaudeCode),
          vscode: Boolean(opts.vscode),
          codexDesktop: Boolean(opts.codexDesktop),
          omp: Boolean(opts.omp),
        },
        scope: opts.scope,
        insiders: Boolean(opts.insiders),
        aggregates: aggregatesGiven(opts),
        yes: Boolean(opts.yes),
      });
      printNext('proxy disconnect');
    });

  // Removed aliases: hidden stubs that accept any options and fail naming the replacement.
  connect.addCommand(removedCommand(CONNECT_DESKTOP_REMOVAL, 'desktop'));
  connect.addCommand(removedCommand(CONNECT_VSCODE_REMOVAL, 'vscode'));

  // Not part of `disconnect`: `--claude-otlp` expands to Claude Desktop, and an analytics disconnect must keep its sign-ins.
  // The restart and Reconnect steps show in this command's own `--help` and, for AC9, at the end of `proxy --help`.
  proxy
    .command('reset-mcp-auth')
    .description('Clear the saved MCP sign-ins of a client so they can be redone')
    .option('--claude-desktop', 'Clear the saved MCP sign-ins from Claude Desktop (the custom3pMcpOAuth entry of its config.json)')
    .addHelpText('after', `\n${RESET_NEXT_STEPS}`)
    .action(async (opts: { claudeDesktop?: boolean }) => {
      await resetMcpAuth({ claudeDesktop: Boolean(opts.claudeDesktop) });
    });

  const inspect = new Command('inspect');
  inspect.description('Inspect proxy integrations and telemetry state');

  inspect.addCommand(deprecatedCommand(INSPECT_DESKTOP_DEPRECATION, 'desktop')
    .description('Inspect Claude Desktop proxy telemetry readiness')
    .option('--limit <count>', 'Maximum number of recent sessions to inspect', String(DEFAULT_DESKTOP_INSPECT_LIMIT))
    .action(async (opts) => {
      const status = await readDaemonStatus();
      // A daemon that is not running leaves its state file; the inspection still shows what it last ran with.
      const state = status.running ? status.state : await readState();
      const limit = Number.parseInt(opts.limit, 10);
      await printDesktopInspection(status.running, state, {
        limit: Number.isFinite(limit) && limit > 0 ? limit : undefined
      });
    }));

  proxy.addCommand(connect);
  // Its only subcommand is deprecated: the group is hidden with it.
  proxy.addCommand(inspect, { hidden: true });
  proxy.addCommand(createProxyAnalyticsCommand());
  proxy.addCommand(createProxyDoctorCommand());
  proxy.addCommand(createProxyClientsCommand());

  return proxy;
}
