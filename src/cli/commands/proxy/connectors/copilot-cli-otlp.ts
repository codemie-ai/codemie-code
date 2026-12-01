/**
 * Writes/removes CodeMie's hooks-only wiring for native (non-managed) GitHub Copilot CLI
 * sessions: one CodeMie-owned hook-definitions file under `$COPILOT_HOME/hooks/` (default
 * `~/.copilot/hooks/`), plus this connector's project scope record
 * (`copilot-connector-scope.ts`). Never written to `.github/hooks/`.
 *
 * v1 scope: hooks-only, no OTel settings, no new route. The hook-file JSON shape below (camelCase
 * event name -> array of `{exec, args, timeoutSec}` entries, with `exec`/`args` as absolute
 * commands and an explicit `timeoutSec`).
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { getDirname } from '@/utils/paths.js';
import { resolveProjectRoot } from '@/utils/project-root.js';
import {
  isCopilotProjectTracked,
  isCopilotConnectorEnabled,
  readCopilotConnectorScope,
  readKeptCopilotConnectorScope,
  writeCopilotConnectorScope,
  type CopilotConnectorScope,
} from '@/agents/core/copilot-connector-scope.js';
import { addProjectPath, removeProjectPath } from '@/agents/core/project-allowlist.js';
import { getCopilotHome } from '@/agents/plugins/copilot-cli/copilot-cli.paths.js';
import { CLI_HOOK_EVENT_NAMES, COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { removeFileThroughLink, writeAtomically } from './vscode.js';
import { processHookRuntime, type HookRuntime } from './hook-runtime.js';

export const CLI_HOOK_TIMEOUT_SECONDS = 30;
const CLI_HOOK_FILE_NAME = 'codemie-copilot-cli-hooks.json';

export interface WriteCopilotCliOtlpOptions {
  scope?: 'user' | 'project';
  /** With no `scope`: an enabled project-scope record is written back as it is, anything else is scope `user`. */
  keepProjectList?: boolean;
  /** The Node and the environment the hook entries carry; this process's own by default. */
  runtime?: HookRuntime;
}

export interface WriteCopilotCliOtlpResult {
  hookFilePath: string;
  hookEvents: number;
  /** Tracked project roots; empty means all projects. */
  allowlist: string[];
}

export interface RemoveCopilotCliOtlpOptions {
  scope?: 'user' | 'project';
}

export interface RemoveCopilotCliOtlpResult {
  removed: boolean;
  mode: 'entry-removed' | 'full' | 'noop';
  hookFilePath: string;
  reason?: string;
  allowlist?: string[];
}

/** The Copilot CLI home this connector's hooks file is built from. */
export function copilotCliHome(): string {
  return getCopilotHome();
}

export function getCopilotCliHookFilePath(): string {
  return join(getCopilotHome(), 'hooks', CLI_HOOK_FILE_NAME);
}

/**
 * Absolute `node` + script path per event, so the hook runner's PATH doesn't matter; `env` only when the runtime
 * carries a variable.
 */
function resolveHookEntry(eventName: string, runtime: HookRuntime, source?: string): Record<string, unknown> {
  // dist/cli/commands/proxy/connectors/copilot-cli-otlp.js -> ../../../../../bin/codemie.js (repo root's bin/)
  const cliEntry = join(getDirname(import.meta.url), '../../../../../bin/codemie.js');
  return {
    exec: runtime.node,
    args: [
      cliEntry, 'hook', '--agent', COPILOT_CLI_OTLP_AGENT_NAME, '--event', eventName,
      ...(source ? ['--source', source] : []),
    ],
    timeoutSec: CLI_HOOK_TIMEOUT_SECONDS,
    ...(Object.keys(runtime.env).length > 0 ? { env: runtime.env } : {}),
  };
}

/**
 * The Node and the `bin/codemie.js` the Copilot CLI hook file's codemie entries run (the first entry whose `args` are
 * `[<script>, 'hook', …]`: its `exec`, `null` when not a string, and `args[0]`), or null: no file, an unreadable one,
 * no such entry. Never throws, writes nothing.
 */
export async function readCopilotCliHookCommand(): Promise<{ node: string | null; script: string } | null> {
  try {
    const parsed = JSON.parse(await readFile(getCopilotCliHookFilePath(), 'utf-8')) as { hooks?: unknown };
    const hooks = parsed.hooks;
    if (!hooks || typeof hooks !== 'object') return null;
    for (const entries of Object.values(hooks)) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        const { args, exec } = (entry ?? {}) as { args?: unknown; exec?: unknown };
        if (Array.isArray(args) && typeof args[0] === 'string' && args[1] === 'hook') {
          return { node: typeof exec === 'string' ? exec : null, script: args[0] };
        }
      }
    }
    return null;
  } catch (error) {
    logger.debug('[proxy] Copilot CLI hook file not readable', ...sanitizeLogArgs({ error: String(error) }));
    return null;
  }
}

/**
 * The `bin/codemie.js` the Copilot CLI hook file's codemie entries run ({@link readCopilotCliHookCommand}'s script),
 * or null. Never throws, writes nothing.
 */
export async function readCopilotCliHookInstall(): Promise<string | null> {
  return (await readCopilotCliHookCommand())?.script ?? null;
}

export interface CopilotHookFileOptions {
  /** `--source` marker on every entry (the launcher's own file uses `plugin`); the connector's entries carry none. */
  source?: string;
}

/** Copilot CLI hook config: `version` must be the literal 1 and events live under `hooks`. */
export function buildHookFileContent(
  runtime: HookRuntime = processHookRuntime(),
  opts: CopilotHookFileOptions = {}
): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const eventName of CLI_HOOK_EVENT_NAMES) {
    hooks[eventName] = [resolveHookEntry(eventName, runtime, opts.source)];
  }
  return { version: 1, hooks };
}

async function resolveScope(opts: WriteCopilotCliOtlpOptions): Promise<CopilotConnectorScope> {
  if (opts.scope === undefined && opts.keepProjectList) {
    return readKeptCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME);
  }
  if (opts.scope !== 'project') {
    return { enabled: true, scope: 'user' };
  }
  const existing = await readCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME);
  const currentPaths = existing.kind === 'ok' && existing.value.enabled && existing.value.scope === 'project'
    ? existing.value.paths
    : [];
  const paths = await addProjectPath(currentPaths, resolveProjectRoot());
  return { enabled: true, scope: 'project', paths };
}

export async function writeCopilotCliOtlpConfig(
  opts: WriteCopilotCliOtlpOptions = {}
): Promise<WriteCopilotCliOtlpResult> {
  const hookFilePath = getCopilotCliHookFilePath();

  await writeAtomically(hookFilePath, `${JSON.stringify(buildHookFileContent(opts.runtime), null, 2)}\n`);

  const scope = await resolveScope(opts);
  await writeCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME, scope);

  const allowlist = scope.enabled && scope.scope === 'project' ? scope.paths : [];
  logger.info(
    '[proxy] Configured Copilot CLI hooks-only analytics',
    ...sanitizeLogArgs({ hookFilePath, hookEvents: CLI_HOOK_EVENT_NAMES.length, allowlist })
  );

  return { hookFilePath, hookEvents: CLI_HOOK_EVENT_NAMES.length, allowlist };
}

export async function removeCopilotCliOtlpConfig(
  opts: RemoveCopilotCliOtlpOptions = {}
): Promise<RemoveCopilotCliOtlpResult> {
  const hookFilePath = getCopilotCliHookFilePath();

  if (opts.scope === 'project') {
    const existing = await readCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME);
    if (existing.kind !== 'ok' || !existing.value.enabled || existing.value.scope !== 'project') {
      return {
        removed: false,
        mode: 'noop',
        hookFilePath,
        reason: existing.kind === 'corrupt'
          ? 'connector scope config is corrupt; fix it manually or disconnect without --scope project'
          : 'connector is not scoped to specific projects',
      };
    }
    const projectRoot = resolveProjectRoot();
    const remaining = await removeProjectPath(existing.value.paths, projectRoot);
    if (remaining.length === existing.value.paths.length) {
      return { removed: false, mode: 'noop', hookFilePath, reason: 'current project is not tracked' };
    }
    if (remaining.length > 0) {
      await writeCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME, {
        enabled: true,
        scope: 'project',
        paths: remaining,
      });
      logger.info('[proxy] Removed project from Copilot CLI analytics scope', ...sanitizeLogArgs({ remaining }));
      return { removed: true, mode: 'entry-removed', hookFilePath, allowlist: remaining };
    }
    // Last tracked project removed: fall through to full removal below.
  }

  const existed = existsSync(hookFilePath);
  if (existed) {
    await removeFileThroughLink(hookFilePath);
  }
  await writeCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME, { enabled: false });

  if (!existed) {
    return { removed: false, mode: 'noop', hookFilePath, reason: 'no CodeMie hook file found' };
  }

  logger.info('[proxy] Removed Copilot CLI analytics hooks', ...sanitizeLogArgs({ hookFilePath }));
  return { removed: true, mode: 'full', hookFilePath };
}

/**
 * Whether CodeMie's own entries of Copilot CLI are in place now — what {@link removeCopilotCliOtlpConfig} removes: its
 * hook file exists, or its scope record is enabled. A scope record that does not read counts as not enabled.
 */
export async function hasCopilotCliOtlpHooks(): Promise<boolean> {
  if (existsSync(getCopilotCliHookFilePath())) return true;
  return isCopilotConnectorEnabled(COPILOT_CLI_OTLP_AGENT_NAME);
}

/** Allowlist read used by `codemie proxy status`. */
export async function describeCopilotCliScope(): Promise<string> {
  const scope = await readCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME);
  if (scope.kind === 'corrupt') return 'corrupt (fix manually or reconnect)';
  if (!scope.value.enabled) return 'disabled';
  if (scope.value.scope === 'user') return 'all projects';
  return scope.value.paths.join(', ') || 'no projects tracked';
}

/** Exposed for tests / `isTracked()` parity checks only; not part of the write path above. */
export async function isCopilotCliCwdTracked(cwd: string | undefined): Promise<boolean> {
  return isCopilotProjectTracked(cwd, await readCopilotConnectorScope(COPILOT_CLI_OTLP_AGENT_NAME));
}
