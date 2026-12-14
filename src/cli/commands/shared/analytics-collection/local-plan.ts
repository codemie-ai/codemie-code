/**
 * The local plan: what makes the local folder the machine's background destination and sets its clients up. First,
 * inside one hold of the daemon lock, the analytics folder, the local daemon (when the plan starts one) and then the
 * local-folder record — after the daemon runs, before the lock is released; then one step per client. Each step is
 * undone, last first, when the plan fails after it.
 */
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import {
  getCopilotConnectorsConfigPath,
  readCopilotConnectorScope,
  readCopilotConnectorsFile,
} from '@/agents/core/copilot-connector-scope.js';
import {
  analyticsFolderRoot,
  ensureAnalyticsFolder,
  removeMadeAnalyticsFolder,
} from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { CodeMieError, ConfigurationError, getErrorMessage } from '@/utils/errors.js';
import { writePrivateText } from '../../analytics/sync/private-file.js';
import { isMemberFound, type AnalyticsMember } from '../../proxy/analytics-clients.js';
import { requestedDaemonPort } from '../../proxy/connect-orchestrator.js';
import { claudeCodeHome, readClaudeCodeSignalEndpoints } from '../../proxy/connectors/claude-code-settings-reads.js';
import {
  hasClaudeCodeOtlpHooks,
  readSettingsFile,
  removeClaudeCodeOtlpConfig,
  SETTINGS_BACKUP_SUFFIX,
  writeClaudeCodeOtlpConfig,
} from '../../proxy/connectors/claude-code-otlp.js';
import {
  getCopilotChatHookFileLocationKey,
  getCopilotChatHookFilePath,
  getVsCodeChatSettingsPath,
  hasCopilotChatOtlpHooks,
  readVsCodeChatSettings,
  removeCopilotChatOtlpConfig,
  writeCopilotChatOtlpConfig,
} from '../../proxy/connectors/copilot-chat-otlp.js';
import {
  copilotCliHome,
  getCopilotCliHookFilePath,
  hasCopilotCliOtlpHooks,
  removeCopilotCliOtlpConfig,
  writeCopilotCliOtlpConfig,
} from '../../proxy/connectors/copilot-cli-otlp.js';
import { localHookRuntime, type HookRuntime } from '../../proxy/connectors/hook-runtime.js';
import { writeAtomically } from '../../proxy/connectors/vscode.js';
import { CONNECTION_FILE, DEFAULT_GATEWAY_KEY, readState, stopDaemon } from '../../proxy/daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { isLiveLocal, spawnLocalDaemon } from '../../proxy/local-daemon.js';
import { getClaudeSettingsPath } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { storedDestinationPath, writeLocalFolderDestination } from './stored-destination.js';


/** What one client step ended in: set up, not on the machine, or left as it is with the reason. */
export interface StepOutcome {
  name: string;
  state: 'done' | 'absent' | 'skipped';
  note?: string;
}

export interface LocalClient {
  name: string;
  label: string;
  member: AnalyticsMember;
  /** The folder the client keeps on this machine, `undefined` for a client with none of its own. */
  home(): string | undefined;
  /** Whether CodeMie has set the client up. */
  setUp(): Promise<boolean>;
  /** Whether any of CodeMie's entries of the client is in place now: what `remove` would take away. */
  hasEntries(): Promise<boolean>;
  /** Throws a `ConfigurationError` when the client's own config keeps the plan from setting it up; only reads. */
  refused?(): Promise<void>;
  /** Throws a `ConfigurationError` when what `remove` reads before and between its writes cannot be read; only reads. */
  unreadable(): Promise<void>;
  write(runtime: HookRuntime, daemon: { url: string; gatewayKey: string } | undefined): Promise<void>;
  remove(): Promise<void>;
  /** Every file `write` may change: what the step's undo puts back. */
  files(): string[];
}

async function copilotEnabled(agentName: string): Promise<boolean> {
  const scope = await readCopilotConnectorScope(agentName);
  return scope.kind === 'ok' && scope.value.enabled;
}

async function claudeCodeRefused(): Promise<void> {
  // A per-signal endpoint of the user's keeps that signal away from the local proxy.
  const endpoints = await readClaudeCodeSignalEndpoints();
  if (endpoints.length > 0) throw new ConfigurationError(`its settings already send telemetry elsewhere (${endpoints.join(', ')})`);
}

async function copilotChatRefused(): Promise<void> {
  // VS Code loads a hook file only by a workspace-relative or `~/` path.
  if (!getCopilotChatHookFileLocationKey().startsWith('~/')) {
    throw new ConfigurationError('its hook file is outside the home folder');
  }
}

/** The clients of the local folder, in install order: what the plan sets up and `sync uninstall` clears. */
export const LOCAL_CLIENTS: readonly LocalClient[] = [
  {
    name: 'claude-code',
    label: 'Claude Code',
    member: 'claudeCodeOtlp',
    home: claudeCodeHome,
    setUp: hasClaudeCodeOtlpHooks,
    // A settings file that cannot be read or parsed throws the reader's `ConfigurationError`.
    hasEntries: async () => {
      await readSettingsFile(getClaudeSettingsPath());
      return hasClaudeCodeOtlpHooks();
    },
    refused: claudeCodeRefused,
    // `hasEntries`, asked first, has read and parsed the settings `remove` reads.
    unreadable: async () => undefined,
    async write(runtime, daemon) {
      await claudeCodeRefused();
      if (daemon === undefined && !(await isLiveLocal(await readState()))) {
        throw new CodeMieError('The local analytics proxy stopped before Claude Code was set up.');
      }
      await writeClaudeCodeOtlpConfig({ keepProjectList: true, runtime, daemon, promptStatus: null });
    },
    remove: async () => {
      await removeClaudeCodeOtlpConfig();
    },
    files: () => [getClaudeSettingsPath(), `${getClaudeSettingsPath()}${SETTINGS_BACKUP_SUFFIX}`],
  },
  {
    name: 'copilot-cli',
    label: 'Copilot CLI',
    member: 'copilotCliOtlp',
    home: copilotCliHome,
    setUp: () => copilotEnabled(COPILOT_CLI_OTLP_AGENT_NAME),
    hasEntries: hasCopilotCliOtlpHooks,
    unreadable: async () => {
      await readCopilotConnectorsFile();
    },
    write: async (runtime) => {
      await writeCopilotCliOtlpConfig({ keepProjectList: true, runtime });
    },
    remove: async () => {
      await removeCopilotCliOtlpConfig();
    },
    files: () => [getCopilotCliHookFilePath(), getCopilotConnectorsConfigPath()],
  },
  {
    name: 'copilot-chat',
    label: 'Copilot Chat',
    member: 'copilotChatOtlp',
    home: () => undefined,
    setUp: () => copilotEnabled(COPILOT_CHAT_OTLP_AGENT_NAME),
    hasEntries: hasCopilotChatOtlpHooks,
    refused: copilotChatRefused,
    unreadable: async () => {
      await readVsCodeChatSettings();
      await readCopilotConnectorsFile();
    },
    write: async (runtime) => {
      await copilotChatRefused();
      await writeCopilotChatOtlpConfig({ keepProjectList: true, runtime });
    },
    remove: async () => {
      await removeCopilotChatOtlpConfig();
    },
    files: () => [getCopilotChatHookFilePath(), getVsCodeChatSettingsPath(), getCopilotConnectorsConfigPath()],
  },
];

/** Whether a client is on the machine. */
export type ClientLookup = (client: LocalClient) => Promise<boolean>;

/** The lookup of `sync install`: the client's binary or its editor folder. */
export const memberFound: ClientLookup = (client) => isMemberFound(client.member, { insiders: false });

/** The lookup of a scheduled run, whose `PATH` finds no client's binary: that, or the client's own folder. */
export const foundByMemberOrHome: ClientLookup = async (client) => {
  if (await memberFound(client)) return true;
  const home = client.home();
  return home !== undefined && existsSync(home);
};

/** The reason a writer or reader refused, as the plan's note: the writer's own fix is left out. */
function skipNote(error: ConfigurationError): string {
  return error.message
    .split(' — ')[0]
    .replace(/^Claude Code settings already contain conflicting env values for: (.*)$/, 'its settings already send telemetry elsewhere ($1)');
}

/** A Node system error of the filesystem (`EACCES`, `EROFS`, …): its `code`, else null. */
function systemErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, errno, syscall } = error as { code?: unknown; errno?: unknown; syscall?: unknown };
  return typeof code === 'string' && typeof errno === 'number' && typeof syscall === 'string' ? code : null;
}

/**
 * The clients `found` finds that CodeMie has not set up, each with the reason it cannot be when its readers or its
 * own config say so. Writes nothing and never rejects.
 */
export async function clientsNotSetUp(found: ClientLookup = memberFound): Promise<{ label: string; reason?: string }[]> {
  const entries: { label: string; reason?: string }[] = [];
  for (const client of LOCAL_CLIENTS) {
    if (!(await found(client).catch(() => false))) continue;
    if (await client.setUp().catch(() => false)) continue;
    try {
      await client.hasEntries();
      await client.refused?.();
      entries.push({ label: client.label });
    } catch (error) {
      entries.push(error instanceof ConfigurationError ? { label: client.label, reason: skipNote(error) } : { label: client.label });
    }
  }
  return entries;
}

/** Whether some client `found` finds can be set up: set up already, or its readers and own config refuse nothing. */
export async function anyClientCanBeSetUp(found: ClientLookup = memberFound): Promise<boolean> {
  for (const client of LOCAL_CLIENTS) {
    if (!(await found(client).catch(() => false))) continue;
    try {
      await client.hasEntries();
      await client.refused?.();
      return true;
    } catch {
      // This client cannot be set up; the next may.
    }
  }
  return false;
}

interface Step {
  undo(): Promise<void>;
}

/**
 * What a plan changed and could not put back: every part of the undo that failed, after the plan's own error when the
 * undo followed one.
 */
export class LocalPlanUndoError extends CodeMieError {
  constructor(
    readonly failures: string[],
    readonly planError?: unknown
  ) {
    const reason = planError === undefined ? '' : `${getErrorMessage(planError)}; `;
    super(`${reason}what the plan changed could not be undone: ${failures.join('; ')}`);
    this.name = 'LocalPlanUndoError';
  }
}

function failuresOf(error: unknown): string[] {
  if (error instanceof LocalPlanUndoError && error.planError === undefined) return error.failures;
  return (error instanceof AggregateError ? error.errors : [error]).map((one) => getErrorMessage(one));
}

/** Runs every part whatever the others did, then rejects once with the failures of all. */
async function runEvery(parts: (() => Promise<unknown>)[]): Promise<void> {
  const failures: string[] = [];
  for (const part of parts) {
    try {
      await part();
    } catch (error) {
      failures.push(...failuresOf(error));
    }
  }
  if (failures.length > 0) throw new LocalPlanUndoError(failures);
}

/** Runs the undo of a plan that failed with `error`, then throws `error`; an undo that rejects adds its failures to it. */
async function undoThenThrow(error: unknown, undo: () => Promise<void>): Promise<never> {
  try {
    await undo();
  } catch (undoError) {
    const earlier = error instanceof LocalPlanUndoError ? error : undefined;
    throw new LocalPlanUndoError([...(earlier?.failures ?? []), ...failuresOf(undoError)], earlier ? earlier.planError : error);
  }
  throw error;
}

/** The code of an error, else its message. */
function codeOrMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : getErrorMessage(error);
}

/**
 * A client's step: `absent` when `found` does not find it; `skipped` with the reason when its readers throw a
 * `ConfigurationError` before the write, its files cannot be read (a filesystem error), or the writer throws a
 * `ConfigurationError` or a filesystem error (each file it changed then gets back the bytes it had before the write;
 * a put-back that fails too is added to the note, and the step's undo tries it again); any other error fails the plan.
 * The put-back tries every file and touches only one whose bytes differ from those read before the write: it writes
 * them back, or removes a file that was not there.
 */
async function applyClient(
  client: LocalClient,
  runtime: HookRuntime,
  daemon: { url: string; gatewayKey: string } | undefined,
  found: ClientLookup
): Promise<{ outcome: StepOutcome; step: Step }> {
  const none: Step = { undo: async () => undefined };
  if (!(await found(client))) return { outcome: { name: client.name, state: 'absent' }, step: none };
  try {
    await client.hasEntries();
  } catch (error) {
    if (error instanceof ConfigurationError) return { outcome: { name: client.name, state: 'skipped', note: skipNote(error) }, step: none };
    throw error;
  }
  let before: { path: string; raw: string | null }[];
  try {
    before = await Promise.all(client.files().map(async (path) => ({ path, raw: await readRaw(path) })));
  } catch (error) {
    const code = systemErrorCode(error);
    if (code !== null) return { outcome: { name: client.name, state: 'skipped', note: `its files could not be read (${code})` }, step: none };
    throw error;
  }
  // Every file is tried whatever the others did; the failures leave together.
  const putBack = async (): Promise<void> => {
    const failed: unknown[] = [];
    for (const { path, raw } of before) {
      try {
        if ((await readRaw(path)) !== raw) await (raw === null ? rm(path, { force: true }) : writeAtomically(path, raw));
      } catch (error) {
        failed.push(error);
      }
    }
    if (failed.length > 0) throw new AggregateError(failed, 'files could not be put back');
  };
  try {
    await client.write(runtime, daemon);
  } catch (error) {
    const code = systemErrorCode(error);
    let note: string;
    if (error instanceof ConfigurationError) note = skipNote(error);
    else if (code !== null) note = `its files could not be written (${code})`;
    else return undoThenThrow(error, putBack);
    let step = none;
    try {
      await putBack();
    } catch (putBackError) {
      note += `; its files could not be put back (${codeOrMessage((putBackError as AggregateError).errors[0])})`;
      // The plan's undo tries these files again.
      step = { undo: putBack };
    }
    return { outcome: { name: client.name, state: 'skipped', note }, step };
  }
  return { outcome: { name: client.name, state: 'done' }, step: { undo: putBack } };
}

/** A file's text, `null` when there is none. */
async function readRaw(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Puts back a file read by `readRaw`: removed when there was none. */
async function restoreRaw(path: string, raw: string | null): Promise<void> {
  if (raw === null) await rm(path, { force: true });
  else await writePrivateText(path, raw);
}

export interface LocalPlanOptions {
  /**
   * A project's destination is replaced: inside the lock hold the profile's daemon is stopped (it flushes) and the
   * connection record removed, so nothing on the machine names the replaced project.
   */
  replace: boolean;
  /** Start the local daemon unless one is live; a scheduled run's job process cannot keep one alive. */
  startDaemon: boolean;
  found: ClientLookup;
}

export interface LocalPlanRun {
  clients: StepOutcome[];
  /**
   * Undoes the plan, last step first, every step whatever the others did; the record and the connection record are
   * put back under the lock. Rejects with a `LocalPlanUndoError` when any part fails.
   */
  undo(): Promise<void>;
}

/** Undoes every step, last first, whatever the others did; rejects once with a `LocalPlanUndoError`. */
async function undoAll(steps: Step[]): Promise<void> {
  await runEvery([...steps].reverse().map((step) => () => step.undo()));
}

/**
 * The lock hold of the plan: the folder made, the profile's daemon stopped and the connection record removed on a
 * replacement, the local daemon started unless one is live, the local-folder record written last.
 */
async function holdLock(opts: LocalPlanOptions): Promise<{ step: Step; daemon?: { url: string; gatewayKey: string } }> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const record = await readRaw(storedDestinationPath());
    const connection = await readRaw(CONNECTION_FILE);
    const port = await requestedDaemonPort();
    const gatewayKey = (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
    let started = false;
    let made: string | undefined;
    // Run as it is inside this hold; the plan's caller runs it later under the lock, which is not re-entrant. Every
    // part runs whatever the others did.
    const restore = (): Promise<void> => runEvery([
      () => restoreRaw(storedDestinationPath(), record),
      () => restoreRaw(CONNECTION_FILE, connection),
      async () => {
        if (started) await stopDaemon();
      },
      () => removeMadeAnalyticsFolder(made),
    ]);
    const step: Step = { undo: () => withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, restore) };
    try {
      made = await ensureAnalyticsFolder();
      if (opts.replace) {
        await stopDaemon();
        // Only once the stop returned: a stop that throws is not asked again by the undo.
        started = true;
        await rm(CONNECTION_FILE, { force: true });
      }
      if (opts.startDaemon && !(await isLiveLocal(await readState()))) {
        await spawnLocalDaemon(port);
        started = true;
      }
      await writeLocalFolderDestination();
    } catch (error) {
      return undoThenThrow(error, restore);
    }
    return { step, ...(opts.startDaemon ? {} : { daemon: { url: `http://127.0.0.1:${port}`, gatewayKey } }) };
  });
}

/**
 * Runs the local plan. Throws, after undoing what it did, for a `CODEMIE_HOME` that cannot be written into a hook, a
 * failed lock hold, a daemon on Windows that the hold's stop cannot prove, or a client step that failed otherwise than
 * by a skip — a `LocalPlanUndoError` naming the plan's error and the undo's failures when the undo rejects too; answers
 * the client outcomes and the undo.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function runLocalPlan(opts: LocalPlanOptions): Promise<LocalPlanRun> {
  const runtime = await localHookRuntime();
  const held = await holdLock(opts);
  const steps: Step[] = [held.step];
  const clients: StepOutcome[] = [];
  try {
    for (const client of LOCAL_CLIENTS) {
      const { outcome, step } = await applyClient(client, runtime, held.daemon, opts.found);
      clients.push(outcome);
      steps.push(step);
    }
  } catch (error) {
    return undoThenThrow(error, () => undoAll(steps));
  }
  return { clients, undo: () => undoAll(steps) };
}

/** The local folder as the install summary and `sync status` name it. */
export function localModeText(): string {
  return `local — delivers the OTLP files of ${analyticsFolderRoot()} beside the JSON report`;
}

/** The label of a client outcome. */
function labelOf(outcome: StepOutcome): string {
  return LOCAL_CLIENTS.find((client) => client.name === outcome.name)?.label ?? outcome.name;
}

/** The summary of the clients: set up, skipped with the reason, not found. */
export function clientLines(clients: readonly StepOutcome[]): string[] {
  const done = clients.filter((outcome) => outcome.state === 'done').map(labelOf);
  const absent = clients.filter((outcome) => outcome.state === 'absent').map(labelOf);
  return [
    ...(done.length > 0 ? [`  Clients set up:   ${done.join(', ')}`] : []),
    ...clients.filter((outcome) => outcome.state === 'skipped').map((outcome) => `  Skipped:          ${labelOf(outcome)} — ${outcome.note}`),
    ...(absent.length > 0 ? [`  Not found:        ${absent.join(', ')}`] : []),
  ];
}
