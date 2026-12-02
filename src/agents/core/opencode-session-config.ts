/**
 * Single owner of the OpenCode config CodeMie hands to the child process.
 * Guarantees `experimental.subagent_depth >= 2` is always supplied inline, preserves the
 * user's effective `experimental` options, and splits oversized config into a temp file.
 */
import { MAX_ENV_SIZE, writeConfigToTempFile } from './temp-config.js';
import { logger } from '../../utils/logger.js';
import { readUserConfigLayers, readConfigFile, parseText, resolveExperimental } from './opencode-user-config.js';
import { emitNotices } from './opencode-notices.js';

export interface SessionConfigOptions {
  agentTag: 'opencode' | 'codemie-code';
  silent: boolean;
  cwd?: string;
}

function pluginKey(p: unknown): string | undefined {
  if (typeof p === 'string') return p;
  if (Array.isArray(p) && typeof p[0] === 'string') return p[0];
  return undefined;
}

/** Concatenate plugin lists, deduping by name (string or a tuple's first element) and keeping the tuple form. */
function mergePlugins(...lists: unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      const key = pluginKey(p);
      if (key === undefined) {
        out.push(p);
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

export function applyOpenCodeSessionConfig(
  env: NodeJS.ProcessEnv,
  generated: Record<string, unknown> | undefined,
  opts: SessionConfigOptions
): void {
  // Read before any env mutation so nothing we write is mistaken for user input.
  const { layers, problems } = readUserConfigLayers(env, opts.cwd ?? process.cwd());
  const { experimental, raisedFrom } = resolveExperimental(layers);
  emitNotices(problems, raisedFrom, opts.silent);

  const userInline = layers.find((l) => l.layer === 'inline')?.config ?? {};
  const gen = generated ?? {};

  const merged: Record<string, unknown> = { ...userInline, ...gen, experimental };
  const plugins = mergePlugins(userInline.plugin, gen.plugin);
  if (plugins.length > 0) merged.plugin = plugins;

  const mergedJson = JSON.stringify(merged);
  if (generated === undefined || mergedJson.length <= MAX_ENV_SIZE) {
    env.OPENCODE_CONFIG_CONTENT = mergedJson;
    return;
  }

  logger.warn(`Config size (${mergedJson.length} bytes) exceeds env var limit (${MAX_ENV_SIZE}), using temp file fallback`, {
    agent: opts.agentTag
  });
  const configPath = writeConfigToTempFile(JSON.stringify(generated), opts.agentTag);
  logger.debug(`[${opts.agentTag}] Wrote config to temp file: ${configPath}`);
  const { experimental: _ignored, ...userRest } = userInline;
  void _ignored;
  env.OPENCODE_CONFIG = configPath;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...userRest, experimental });
}

/** File named by OPENCODE_CONFIG overlaid by inline OPENCODE_CONFIG_CONTENT (inline `experimental` replaces whole). */
export function readEffectiveOpenCodeConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const fromFile = env.OPENCODE_CONFIG ? readConfigFile(env.OPENCODE_CONFIG).config ?? {} : {};
  const fromInline = env.OPENCODE_CONFIG_CONTENT ? parseText(env.OPENCODE_CONFIG_CONTENT, 'OPENCODE_CONFIG_CONTENT').config ?? {} : {};
  return { ...fromFile, ...fromInline };
}
