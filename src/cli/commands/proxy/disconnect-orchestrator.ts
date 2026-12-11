/**
 * `codemie proxy disconnect` — reverse what `connect` wrote for a target.
 *
 * The daemon is deliberately left running: it may still be serving other
 * connected targets, and stopping it is `codemie proxy stop`'s job.
 */
import chalk from 'chalk';

import { DEPRECATION_REMOVE_ON, registerDeprecation, type DeprecationEntry } from '@/cli/deprecation.js';
import { logger } from '@/utils/logger.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { sanitizeLogArgs } from '@/utils/security.js';

import { removeCodexDesktopConfig } from './connectors/codex-desktop.js';
import { removeClaudeCodeOtlpConfig } from './connectors/claude-code-otlp.js';
import { removeCopilotChatOtlpConfig } from './connectors/copilot-chat-otlp.js';
import { removeCopilotCliOtlpConfig } from './connectors/copilot-cli-otlp.js';
import { removeOmpExtension } from './connectors/omp.js';
import { getDesktopBaseDir, removeDesktopConfig } from './connectors/desktop.js';
import { displayName, displayPath, summarizeNames } from './connectors/desktop-import.js';
import { restoreUserProfile, type RestoreResult } from './connectors/desktop-library.js';
import { removeVsCodeClaudeCodeConfig } from './connectors/vscode-claude-code.js';
import { removeVsCodeLanguageModelsConfig } from './connectors/vscode.js';
import {
  ANALYTICS_AGGREGATES,
  aggregateListRows,
  isMemberFound,
  memberConfiguration,
  MEMBER_LABELS,
  membersOf,
  type AggregateId,
} from './analytics-clients.js';
import { DEFAULT_GATEWAY_KEY, readState } from './daemon-manager.js';
import { formatFlagRows } from './flag-list.js';
import { confirmAction } from './confirm-action.js';
import type { ClientTarget } from './client-targets.js';

export interface DisconnectTargets {
  claudeCodeOtlp?: boolean;
  copilotChatOtlp?: boolean;
  copilotCliOtlp?: boolean;
  claudeDesktop?: boolean;
  vscodeClaudeCode?: boolean;
  vscode?: boolean;
  codexDesktop?: boolean;
  omp?: boolean;
}

export interface DisconnectOptions {
  targets: DisconnectTargets;
  /** Left undefined when `--scope` is omitted; coalesced to `user` after the ignored-flag checks. */
  scope?: 'user' | 'project';
  insiders?: boolean;
  /** The analytics aggregates given; absent is none. */
  aggregates?: readonly AggregateId[];
  /** `--yes`: remove the listed app routes of `--claude-otlp` without asking. */
  yes?: boolean;
}

/**
 * `--claude-otlp` in a run without a terminal and without `--yes`: it still removes the routes while this entry is
 * registered. There is no run-time date check: the release gate (`findPastDue`) fails a build that still registers the entry after its removal date, which forces the removal in code.
 */
export const DISCONNECT_CLAUDE_OTLP_UNATTENDED_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy disconnect --claude-otlp without --yes in a non-interactive run',
  replacement: 'codemie proxy disconnect --claude-otlp --yes',
  removeOn: DEPRECATION_REMOVE_ON,
};
// `disconnect --claude-otlp` stays; only its unattended use without `--yes` is deprecated.
registerDeprecation(DISCONNECT_CLAUDE_OTLP_UNATTENDED_DEPRECATION);

/** The bare `proxy disconnect` target list; every description starts at one column, computed from the longest flag. */
export const DISCONNECT_TARGET_LIST = [
  'Select at least one target to disconnect:',
  '',
  ...formatFlagRows([
    ['--claude-desktop', 'Claude Desktop app (removes the gateway config and managed MCP servers)'],
    ['--vscode', 'VS Code BYOK (removes the CodeMie provider)'],
    ['--vscode-claude-code', 'VS Code Claude Code extension (removes the ANTHROPIC_* settings)'],
    ['--codex-desktop', 'Codex desktop app (removes the CodeMie block from ~/.codex/config.toml)'],
    ['--omp', 'oh-my-pi (removes the CodeMie model catalog extension)'],
    ...aggregateListRows((a) => a.disconnectListLine),
  ]),
  '',
  'Example:',
  '  codemie proxy disconnect --claude-desktop --vscode-claude-code',
  '  codemie proxy disconnect --all      (every connected target)',
  `  codemie proxy disconnect ${ANALYTICS_AGGREGATES[0].flag}`,
].join('\n');

/** What CodeMie had imported and from which profile, read from the record; one line per non-empty category. */
function describeImported(result: RestoreResult): string[] {
  const { mcp, marketplaces, settings } = result.imported;
  const rows: string[] = [];
  const other = marketplaces.length > 0 || settings.length > 0;
  if (mcp.length > 0) rows.push(`MCP servers (${mcp.length}): ${summarizeNames(mcp)}`);
  else if (other) rows.push('MCP servers: none');
  if (marketplaces.length > 0) rows.push(`Plugins (${marketplaces.length}): ${summarizeNames(marketplaces)}`);
  if (settings.length > 0) rows.push(`Settings (${settings.length}): ${summarizeNames(settings)}`);
  if (rows.length === 0) return ['  CodeMie had imported nothing from your profiles.'];
  const from = result.source ? ` from "${displayName(result.source.name)}"` : '';
  return [`  CodeMie had imported${from}:`, ...rows.map((row) => `    - ${row}`)];
}

/** The report of a disconnect that went through the profile record; the applied profile first. */
function reportRestore(result: RestoreResult): void {
  const applied = result.applied === null ? null : displayName(result.applied);
  if (result.outcome === 'record-dropped') {
    console.log(chalk.yellow(
      'Claude Desktop: the recorded CodeMie profile is no longer CodeMie\'s (its gateway or key was changed); ' +
      'it was dropped from CodeMie\'s record and no Claude Desktop file was changed.'
    ));
  } else {
    console.log(chalk.green('✓ Claude Desktop disconnected'));
  }
  if (result.outcome === 'left-as-is') console.log(`  Applied profile: ${applied ?? 'none'} (left as it is)`);
  else if (result.restored) console.log(`  Applied profile: ${applied ?? 'none'}`);
  else if (result.outcome === 'cleared') console.log(chalk.dim('  Applied profile: none (nothing to restore)'));
  else console.log(`  Applied profile: ${applied ?? 'none'}`);
  for (const line of describeImported(result)) console.log(chalk.dim(line));
  for (const line of describeLibraryAdvice(result, applied)) console.log(chalk.yellow(line));
  console.log(chalk.yellow('⚠ Quit and reopen Claude Desktop to apply the change.'));
}

/** What the user needs to know about the rest of the library: files Desktop cannot load, and what to apply when nothing is. */
function describeLibraryAdvice(result: RestoreResult, applied: string | null): string[] {
  const lines: string[] = [];
  const broken = result.unreadable ?? [];
  if (broken.length > 0) {
    lines.push(
      '⚠ Claude Desktop will not load its configuration while these profile files cannot be read. Fix or remove them:',
      ...broken.slice(0, 3).map((path) => `    ${displayPath(path)}`),
      ...(broken.length > 3 ? [`    and ${broken.length - 3} more`] : [])
    );
  }
  if (applied === null && result.outcome !== 'record-dropped') {
    const own = result.userProfiles ?? [];
    lines.push(
      own.length > 0
        ? `  No profile is applied. In Claude Desktop's settings apply one of yours (${summarizeNames(own)}), or run: codemie proxy connect --claude-desktop`
        : "  No profile is applied. Apply one in Claude Desktop's settings, or run: codemie proxy connect --claude-desktop"
    );
  }
  return lines;
}

export async function disconnectClaudeDesktop(): Promise<void> {
  try {
    const restored = await restoreUserProfile(getDesktopBaseDir());
    if (restored.outcome !== 'no-record') {
      reportRestore(restored);
      return;
    }

    // No record of a CodeMie profile: strip the legacy in-place config the way earlier versions wrote it.
    // removeDesktopConfig takes the shared Desktop-config lock itself
    const result = await removeDesktopConfig();

    if (!result.removed) {
      const reason = result.reason ? ` (${result.reason})` : '';
      console.log(chalk.dim(`Claude Desktop: nothing to disconnect${reason}.`));
      return;
    }

    console.log(chalk.green(`✓ Claude Desktop disconnected (${result.configPath})`));
    if (!result.deletedConfigFile) {
      console.log(chalk.dim('  Kept settings in the config that CodeMie did not write.'));
    }
    console.log(chalk.yellow('⚠ Quit and reopen Claude Desktop to apply the change.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Claude Desktop disconnect failed', ...sanitizeLogArgs({ error: message }));
    console.error(chalk.red(`✗ Claude Desktop — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectVsCodeClaudeCode(insiders: boolean): Promise<void> {
  const label = insiders ? 'VS Code Insiders Claude Code' : 'VS Code Claude Code';
  try {
    const gatewayKey = (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
    const result = await removeVsCodeClaudeCodeConfig(gatewayKey, insiders);

    if (!result.removed) {
      const reason = result.reason ? ` (${result.reason})` : '';
      console.log(chalk.dim(`${label}: nothing to disconnect${reason}.`));
      return;
    }

    console.log(chalk.green(`✓ ${label} disconnected (${result.path})`));
    console.log(chalk.yellow(`⚠ Fully quit and reopen ${insiders ? 'VS Code Insiders' : 'VS Code'} to apply the change.`));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] VS Code Claude Code disconnect failed', ...sanitizeLogArgs({ error: message, insiders }));
    console.error(chalk.red(`✗ ${label} — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectVsCodeByok(insiders: boolean): Promise<void> {
  const label = insiders ? 'VS Code Insiders BYOK' : 'VS Code BYOK';
  try {
    const result = await removeVsCodeLanguageModelsConfig({ insiders });

    if (!result.removed) {
      console.log(chalk.dim(`${label}: nothing to disconnect.`));
      return;
    }

    console.log(chalk.green(`✓ ${label} disconnected`));
    console.log(chalk.yellow('⚠ Reload VS Code to apply the change.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] VS Code BYOK disconnect failed', ...sanitizeLogArgs({ error: message }));
    console.error(chalk.red(`✗ ${label} — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectCodexDesktop(): Promise<void> {
  try {
    const result = await removeCodexDesktopConfig();

    if (!result.removed) {
      console.log(chalk.dim('Codex Desktop: nothing to disconnect.'));
      return;
    }

    console.log(chalk.green(`✓ Codex Desktop disconnected (${result.configPath})`));
    if (result.usedBackup) {
      console.log(chalk.yellow(
        '⚠ Restored the backup because the managed block could not be removed cleanly.'
      ));
    }
    console.log(chalk.yellow('⚠ Quit and reopen the ChatGPT desktop app to apply the change.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Codex Desktop disconnect failed', ...sanitizeLogArgs({ error: message }));
    console.error(chalk.red(`✗ Codex Desktop — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectClaudeCodeOtlp(scope?: 'user' | 'project'): Promise<void> {
  try {
    const result = await removeClaudeCodeOtlpConfig({ scope });

    if (!result.removed) {
      const reason = result.reason ? ` (${result.reason})` : '';
      console.log(chalk.dim(`Claude Code OTLP: nothing to disconnect${reason}.`));
      return;
    }

    if (result.mode === 'entry-removed') {
      console.log(chalk.green(`✓ Project removed from Claude Code OTLP tracking (${result.path})`));
      console.log(chalk.dim('  Still tracked:'));
      for (const projectPath of result.allowlist ?? []) {
        console.log(chalk.dim(`    - ${projectPath}`));
      }
      return;
    }

    console.log(chalk.green(`✓ Claude Code OTLP disconnected (${result.path})`));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`✗ Claude Code OTLP - ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectCopilotChatOtlp(scope?: 'user' | 'project'): Promise<void> {
  try {
    const result = await removeCopilotChatOtlpConfig({ scope });

    if (!result.removed) {
      const reason = result.reason ? ` (${result.reason})` : '';
      console.log(chalk.dim(`Copilot Chat OTLP: nothing to disconnect${reason}.`));
      return;
    }

    if (result.mode === 'entry-removed') {
      console.log(chalk.green(`✓ Project removed from Copilot Chat OTLP tracking (${result.settingsPath})`));
      console.log(chalk.dim('  Still tracked:'));
      for (const projectPath of result.allowlist ?? []) {
        console.log(chalk.dim(`    - ${projectPath}`));
      }
      return;
    }

    console.log(chalk.green(`✓ Copilot Chat OTLP disconnected (${result.settingsPath})`));
    console.log(chalk.yellow('  Restart VS Code to apply changes.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Copilot Chat OTLP disconnect failed', ...sanitizeLogArgs({ error: message }));
    console.error(chalk.red(`✗ Copilot Chat OTLP — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectCopilotCliOtlp(scope?: 'user' | 'project'): Promise<void> {
  try {
    const result = await removeCopilotCliOtlpConfig({ scope });

    if (!result.removed) {
      const reason = result.reason ? ` (${result.reason})` : '';
      console.log(chalk.dim(`Copilot CLI OTLP: nothing to disconnect${reason}.`));
      return;
    }

    if (result.mode === 'entry-removed') {
      console.log(chalk.green(`✓ Project removed from Copilot CLI OTLP tracking (${result.hookFilePath})`));
      console.log(chalk.dim('  Still tracked:'));
      for (const projectPath of result.allowlist ?? []) {
        console.log(chalk.dim(`    - ${projectPath}`));
      }
      return;
    }

    console.log(chalk.green(`✓ Copilot CLI OTLP disconnected (${result.hookFilePath})`));
    console.log(chalk.yellow('  Restart the Copilot CLI to apply changes.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Copilot CLI OTLP disconnect failed', ...sanitizeLogArgs({ error: message }));
    console.error(chalk.red(`✗ Copilot CLI OTLP — ${message}`));
    process.exitCode = 1;
  }
}

export async function disconnectOmp(): Promise<void> {
  try {
    const result = await removeOmpExtension();
    if (!result.removed) {
      console.log(chalk.dim('oh-my-pi: nothing to disconnect.'));
      return;
    }
    console.log(chalk.green(`✓ oh-my-pi disconnected (${result.path})`));
    console.log(chalk.yellow('⚠ Restart omp to drop the codemie and codemie-claude providers.'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`✗ oh-my-pi — ${message}`));
    process.exitCode = 1;
  }
}

/** Whether an app's CodeMie proxy route was read as present, or its check failed (then counted as present and said so). */
export type RouteCheck = 'routed' | 'unchecked';

/** An app whose CodeMie proxy route this run removes. */
export interface PlannedApp {
  label: string;
  check: RouteCheck;
}

/** A VS Code edition (`insiders`) of the extension under a vendor flag: its route to remove, or none on this machine. */
interface PlannedEdition {
  insiders: boolean;
  /** `none-installed`: installed, no route (prints `nothing to disconnect`); `absent`: neither, prints nothing. */
  state: RouteCheck | 'none-installed' | 'absent';
}

/** What a run with an aggregate removes, computed once: both the list shown before the question and the removal use it. */
interface AggregateDisconnectPlan {
  targets: DisconnectTargets;
  editions: PlannedEdition[];
  /** The apps (Claude Desktop, extension editions) whose CodeMie proxy route the run removes. */
  apps: PlannedApp[];
}

/**
 * The plan of an aggregate run. `targets` is a copy without the members an aggregate set that stay as they are: with
 * scope `project` the machine-wide Claude Desktop and extension, left connected; and any member neither found nor
 * configured, which has nothing to remove and prints `<client>: nothing to disconnect.` (not a failure). The extension
 * set by a vendor flag is checked per edition (both stable and Insiders, or Insiders alone with `--insiders`); an
 * edition whose route check throws, and a Claude Desktop whose config read fails, count as routed and are planned as
 * `unchecked`.
 */
async function planAggregateDisconnect(opts: DisconnectOptions): Promise<AggregateDisconnectPlan> {
  if (!opts.aggregates?.length) return { targets: { ...opts.targets }, editions: [], apps: [] };
  const run = { insiders: Boolean(opts.insiders) };
  const members = [...membersOf(opts.aggregates)].filter((member) => opts.targets[member]);
  type Kept = 'run' | RouteCheck | 'kept' | 'nothing' | 'editions';
  const kept = await Promise.all(members.map(async (member): Promise<Kept> => {
    if (opts.scope === 'project' && (member === 'claudeDesktop' || member === 'vscodeClaudeCode')) return 'kept';
    if (member === 'vscodeClaudeCode') return 'editions';
    const [found, configuration] = await Promise.all([isMemberFound(member, run), memberConfiguration(member, run)]);
    // Desktop's route is its applied gateway config; a read that failed is removed too, listed as not checked.
    if (member === 'claudeDesktop' && configuration !== 'absent') return configuration === 'unchecked' ? 'unchecked' : 'routed';
    return found || configuration !== 'absent' ? 'run' : 'nothing';
  }));
  const targets: DisconnectTargets = { ...opts.targets };
  const apps: PlannedApp[] = [];
  let editions: PlannedEdition[] = [];
  for (const [i, member] of members.entries()) {
    const state = kept[i];
    if (state === 'routed' || state === 'unchecked') apps.push({ label: MEMBER_LABELS[member], check: state });
    if (state === 'run' || state === 'routed' || state === 'unchecked') continue;
    targets[member] = false;
    if (kept[i] === 'editions') editions = await planExtensionEditions(opts.insiders ? [true] : [false, true]);
    if (kept[i] === 'nothing') console.log(chalk.dim(`${MEMBER_LABELS[member]}: nothing to disconnect.`));
  }
  const labels = await editionLabels();
  for (const edition of editions) {
    if (edition.state === 'routed' || edition.state === 'unchecked') {
      apps.push({ label: labels(edition.insiders), check: edition.state });
    }
  }
  return { targets, editions, apps };
}

async function editionTarget(insiders: boolean): Promise<ClientTarget | undefined> {
  // Loaded here: `client-targets.ts` imports this module.
  const { CLIENT_TARGETS } = await import('./client-targets.js');
  return CLIENT_TARGETS.find((entry) => entry.id === (insiders ? 'vscode-claude-code-insiders' : 'vscode-claude-code'));
}

async function editionLabels(): Promise<(insiders: boolean) => string> {
  const [stable, insiders] = await Promise.all([editionTarget(false), editionTarget(true)]);
  return (isInsiders) => (isInsiders ? insiders : stable)?.label ?? MEMBER_LABELS.vscodeClaudeCode;
}

/** Each edition's route check, through its client target; a check that throws is `unchecked` (counted as routed). */
async function planExtensionEditions(editions: readonly boolean[]): Promise<PlannedEdition[]> {
  const planned: PlannedEdition[] = [];
  for (const insiders of editions) {
    const target = await editionTarget(insiders);
    if (!target) continue;
    let state: PlannedEdition['state'];
    try {
      state = (await target.isConnected()) ? 'routed' : 'none-installed';
    } catch (error) {
      logger.debug(`[proxy] ${target.id} connected check failed; disconnecting it`, ...sanitizeLogArgs(error));
      state = 'unchecked';
    }
    if (state === 'none-installed' && !(await isMemberFound('vscodeClaudeCode', { insiders }))) state = 'absent';
    planned.push({ insiders, state });
  }
  return planned;
}

/**
 * Removes the extension's CodeMie route from each planned edition that has one (or whose check failed), through the
 * edition's client target (`vscode-claude-code`, `vscode-claude-code-insiders`). An installed edition with no route
 * prints `<target>: nothing to disconnect.`; an edition neither installed nor routed prints nothing.
 */
async function disconnectExtensionEditions(editions: readonly PlannedEdition[]): Promise<void> {
  for (const edition of editions) {
    if (edition.state === 'absent') continue;
    const target = await editionTarget(edition.insiders);
    if (!target) continue;
    if (edition.state === 'none-installed') {
      console.log(chalk.dim(`${target.label}: nothing to disconnect.`));
    } else {
      await target.disconnect?.();
    }
  }
}

/** The lines listing the apps whose CodeMie proxy route the run removes. */
export function plannedAppLines(apps: readonly PlannedApp[]): string[] {
  return [
    'This removes the CodeMie proxy route from:',
    ...apps.map((app) => `  - ${sanitizeDisplayText(app.label)}${app.check === 'unchecked' ? ' (could not be checked)' : ''}`),
  ];
}

/**
 * Disconnects every selected target. Resolves false, after printing the target list and setting exit code 1, when
 * no target was selected (a usage error); true once the selected targets ran, whatever each one reported. A run an
 * aggregate left with nothing to remove prints one line and resolves true.
 */
export async function disconnectTargets(opts: DisconnectOptions): Promise<boolean> {
  const given = opts.targets;
  if (
    !given.codexDesktop && !given.claudeCodeOtlp && !given.copilotChatOtlp && !given.copilotCliOtlp &&
    !given.omp && !given.claudeDesktop && !given.vscodeClaudeCode && !given.vscode
  ) {
    console.log(DISCONNECT_TARGET_LIST);
    process.exitCode = 1;
    return false;
  }

  if (opts.insiders && !given.vscode && !given.vscodeClaudeCode) {
    console.log(
      chalk.yellow('Note: --insiders has no effect without a VS Code target (--vscode / --vscode-claude-code).')
    );
  }
  if (opts.scope && !given.claudeCodeOtlp && !given.copilotChatOtlp && !given.copilotCliOtlp) {
    console.log(chalk.yellow(
      'Note: --scope has no effect without an analytics connector target ' +
      `(${ANALYTICS_AGGREGATES.map((a) => a.flag).join(' / ')}).`
    ));
  }
  const scope = opts.scope ?? 'user';

  const { targets, editions, apps } = await planAggregateDisconnect(opts);
  if (opts.aggregates?.includes('claude-otlp') && apps.length > 0) {
    const go = await confirmAction({
      show: plannedAppLines(apps),
      question: 'Remove the CodeMie proxy route from these apps?',
      yes: Boolean(opts.yes),
      unattended: DISCONNECT_CLAUDE_OTLP_UNATTENDED_DEPRECATION,
    });
    if (!go) {
      console.log(chalk.dim('Nothing changed.'));
      return true;
    }
  }

  if (targets.claudeDesktop) {
    await disconnectClaudeDesktop();
  }

  if (targets.vscodeClaudeCode) {
    await disconnectVsCodeClaudeCode(Boolean(opts.insiders));
  }
  await disconnectExtensionEditions(editions);

  if (targets.vscode) {
    await disconnectVsCodeByok(Boolean(opts.insiders));
  }

  if (targets.codexDesktop) {
    await disconnectCodexDesktop();
  }

  if (targets.claudeCodeOtlp) {
    await disconnectClaudeCodeOtlp(scope);
  }

  if (targets.copilotChatOtlp) {
    await disconnectCopilotChatOtlp(scope);
  }

  if (targets.copilotCliOtlp) {
    await disconnectCopilotCliOtlp(scope);
  }

  if (targets.omp) {
    await disconnectOmp();
  }
  return true;
}
