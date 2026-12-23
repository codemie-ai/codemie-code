/**
 * Default agent lifecycle hooks shared by all CodeMie providers.
 *
 * Installs the agent extension before each run and injects --plugin-dir
 * for Claude Code. Any provider template can spread these hooks rather
 * than duplicating the logic.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentConfig } from '@/agents/core/types.js';
import type { ProviderTemplate } from '@/providers/core/types.js';

interface WithExtensionInstaller {
  getExtensionInstaller?(): {
    install(): Promise<{ success: boolean; action?: string; targetPath: string; error?: string }>;
  };
}

function isCodeMiePlugin(directory: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(directory, '.claude-plugin', 'plugin.json'), 'utf8'));
    return manifest?.name === 'codemie';
  } catch {
    // Leave validation of user plugins to Claude and still load the installed extension.
    return false;
  }
}

/**
 * Prepend the installed extension unless the user explicitly selected a copy of the
 * CodeMie plugin, such as the source checkout used for plugin development.
 * Scanning stops at `--` (everything after is positional prompt text).
 */
export function withExtensionPluginDir(args: string[], pluginDir: string | undefined): string[] {
  if (!pluginDir) return args;

  const target = resolve(pluginDir);
  const end = args.indexOf('--');
  const scoped = end === -1 ? args : args.slice(0, end);
  const alreadyPassed = scoped.some((arg, i) => {
    const value = arg === '--plugin-dir' ? scoped[i + 1]
      : arg.startsWith('--plugin-dir=') ? arg.slice('--plugin-dir='.length)
      : undefined;
    return Boolean(value && (resolve(value) === target || isCodeMiePlugin(value)));
  });

  return alreadyPassed ? args : ['--plugin-dir', pluginDir, ...args];
}

type JsonObject = Record<string, unknown>;

function asJsonObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

/** A `--settings` value as Claude Code takes it: inline JSON, else a path to a JSON file. Undefined when neither reads. */
function readSettingsValue(value: string): JsonObject | undefined {
  try {
    return asJsonObject(JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * For a launch whose per-launch settings file (`launchFile`) carries an `env` block (the session proxy's OTel routing
 * and launch key, or a JWT launch's telemetry-off values) and whose user passed their own `--settings`: the user's
 * settings are merged into the per-launch file (theirs first, the launch's keys and `env` entries winning) and the
 * flag's value is replaced by that file, so both apply. The file keeps the mode it was created with (0600).
 * Left as they are: a per-launch file with no `env` (the user's flag wins, as before) and user settings that cannot be
 * read (Claude Code reports them itself). Scanning stops at `--`.
 */
function withLaunchTelemetrySettings(args: string[], launchFile: string): string[] {
  const launch = readSettingsValue(launchFile);
  const launchEnv = asJsonObject(launch?.['env']);
  if (!launch || !launchEnv) return args;

  const end = args.indexOf('--');
  const limit = end === -1 ? args.length : end;
  const index = args.findIndex((arg, i) => i < limit && (arg === '--settings' || arg.startsWith('--settings=')));
  if (index === -1) return args;
  const inline = args[index] !== '--settings';
  const value = inline ? args[index].slice('--settings='.length) : args[index + 1];
  if (value === undefined || resolve(value) === resolve(launchFile)) return args;
  const user = readSettingsValue(value);
  if (!user) return args;

  try {
    const merged = { ...user, ...launch, env: { ...asJsonObject(user['env']), ...launchEnv } };
    writeFileSync(launchFile, JSON.stringify(merged), 'utf8');
  } catch {
    return args;
  }
  const replaced = [...args];
  if (inline) replaced[index] = `--settings=${launchFile}`;
  else replaced[index + 1] = launchFile;
  return replaced;
}

export const defaultAgentHooks: ProviderTemplate['agentHooks'] = {
  '*': {
    async beforeRun(env: NodeJS.ProcessEnv, config: AgentConfig): Promise<NodeJS.ProcessEnv> {
      const agentName = config.agent;
      if (!agentName) return env;

      // Dynamic import avoids circular dependency — AgentRegistry loads all plugins
      // including provider templates, so top-level import would cause a cycle.
      const { AgentRegistry } = await import('@/agents/registry.js');
      const agent = AgentRegistry.getAgent(agentName);
      if (!agent) return env;

      try {
        const installer = (agent as WithExtensionInstaller).getExtensionInstaller?.();
        if (!installer) return env;

        const result = await installer.install();
        if (result.success) {
          env[`CODEMIE_${agentName.toUpperCase()}_EXTENSION_DIR`] = result.targetPath;
        } else {
          const { logger } = await import('@/utils/logger.js');
          logger.warn(`[${agentName}] Extension installation returned failure: ${result.error || 'unknown error'}`);
          logger.warn(`[${agentName}] Continuing without extension - hooks may not be available`);
        }
      } catch (error) {
        const { logger } = await import('@/utils/logger.js');
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger.error(`[${agentName}] Extension installation threw exception: ${errorMsg}`);
        logger.warn(`[${agentName}] Continuing without extension - hooks may not be available`);
      }

      return env;
    }
  },

  'claude': {
    enrichArgs(args: string[], _config: AgentConfig): string[] {
      let enriched = withExtensionPluginDir(args, process.env.CODEMIE_CLAUDE_EXTENSION_DIR);

      // Claude Code ignores ANTHROPIC_MODEL. Its precedence is
      // `--model` > settings.json `model` > its own default tier, so mapping the
      // profile's model onto ANTHROPIC_MODEL alone (claude.plugin.ts envMapping)
      // never reaches the wire: a developer with `"model"` pinned in
      // ~/.claude/settings.json silently ran every session on that model, and one
      // without it silently ran on the default (opus) tier — in both cases
      // ignoring the model chosen in `codemie setup`.
      //
      // Empty is meaningful and must not be forwarded: anthropic-subscription
      // deliberately blanks CODEMIE_MODEL so the Claude CLI applies its own
      // defaults (anthropic-subscription.template.ts).
      const model = process.env.CODEMIE_MODEL?.trim();
      const hasModelFlag = enriched.some(arg => arg === '--model' || arg.startsWith('--model='));
      if (model && !hasModelFlag) {
        enriched = ['--model', model, ...enriched];
      }

      // Points the /model picker at the CodeMie catalog for this process only (see
      // claude.plugin.ts's beforeRun, which writes the temp file). Deliberately NOT written into
      // ~/.claude/settings.json: that file is shared by every concurrent Claude Code process on
      // the machine, and --settings layers on top of it without affecting any other session.
      const modelPickerSettings = process.env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS;
      const hasSettingsFlag = enriched.some(arg => arg === '--settings' || arg.startsWith('--settings='));
      if (modelPickerSettings && !hasSettingsFlag) {
        enriched = ['--settings', modelPickerSettings, ...enriched];
      } else if (modelPickerSettings) {
        // The per-launch file may be the only carrier of this launch's telemetry env (the session proxy's OTel routing
        // and launch key, or a JWT launch's telemetry-off values): a user --settings must not drop it.
        enriched = withLaunchTelemetrySettings(enriched, modelPickerSettings);
      }

      return enriched;
    }
  }
};
