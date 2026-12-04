/**
 * Single owner of the OpenCode config CodeMie hands to the child process.
 * Guarantees `experimental.subagent_depth >= 2` is always supplied inline, preserves the
 * user's effective `experimental` options, and splits oversized config into a temp file.
 */
import { MAX_ENV_SIZE, writeConfigToTempFile } from './temp-config.js';
import { logger } from '../../utils/logger.js';
import { readUserConfigLayers, readConfigFile, parseText, resolveExperimental, type ConfigProblem } from './opencode-user-config.js';
import { emitNotices } from './opencode-notices.js';
import { ConfigurationError } from '../../utils/errors.js';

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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Recursively merge records; `high` wins on collision, non-record values are replaced. */
function deepMerge(low: Record<string, unknown>, high: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...low };
  for (const [k, v] of Object.entries(high)) {
    const prev = out[k];
    out[k] = isRecord(prev) && isRecord(v) ? deepMerge(prev, v) : v;
  }
  return out;
}

/**
 * Overlay `high` on `low`: top-level keys from `high` win, the provider map is deep-merged
 * (high wins per entry) and plugins are deduped with `high` first so its entries survive.
 */
function layerOver(low: Record<string, unknown>, high: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...low, ...high };
  if (isRecord(low.provider) && isRecord(high.provider)) {
    out.provider = deepMerge(low.provider, high.provider);
  }
  const plugins = mergePlugins(high.plugin, low.plugin);
  if (plugins.length > 0) out.plugin = plugins;
  return out;
}

/** Problems already reported by applyOpenCodeSessionConfig, so the dry-run reader does not repeat them. */
const reportedProblems = new Set<string>();

function problemKey(p: ConfigProblem): string {
  return `${p.kind}:${p.path}`;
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
  for (const p of problems) reportedProblems.add(problemKey(p));

  const userInline = layers.find((l) => l.layer === 'inline')?.config ?? {};
  const gen = generated ?? {};

  const merged: Record<string, unknown> = { ...layerOver(userInline, gen), experimental };

  const mergedJson = JSON.stringify(merged);
  if (generated === undefined || mergedJson.length <= MAX_ENV_SIZE) {
    env.OPENCODE_CONFIG_CONTENT = mergedJson;
    return;
  }

  logger.warn(`Config size (${mergedJson.length} bytes) exceeds env var limit (${MAX_ENV_SIZE}), using temp file fallback`, {
    agent: opts.agentTag
  });
  // The inline layer outranks the file layer, so any key CodeMie generates is folded into the
  // temp file (generated wins) and removed from the inline block; otherwise a user inline value
  // would override CodeMie's. The user's own OPENCODE_CONFIG file layer is folded in too, since
  // OPENCODE_CONFIG is about to point at the temp file.
  const { experimental: _ignored, ...userRest } = userInline;
  void _ignored;
  const userFile = layers.find((l) => l.layer === 'envFile')?.config ?? {};
  const inlineOverlap = Object.fromEntries(Object.entries(userRest).filter(([k]) => k in gen));
  const fileConfig = layerOver(layerOver(userFile, inlineOverlap), gen);
  const inlineRest = Object.fromEntries(Object.entries(userRest).filter(([k]) => !(k in gen)));
  const inlineJson = JSON.stringify({ ...inlineRest, experimental });
  if (inlineJson.length > MAX_ENV_SIZE) {
    throw new ConfigurationError(
      `OpenCode inline config (${inlineJson.length} bytes) exceeds the env var limit (${MAX_ENV_SIZE}); move it into an OPENCODE_CONFIG file`
    );
  }
  const configPath = writeConfigToTempFile(JSON.stringify(fileConfig), opts.agentTag);
  logger.debug(`[${opts.agentTag}] Wrote config to temp file: ${configPath}`);
  env.OPENCODE_CONFIG = configPath;
  env.OPENCODE_CONFIG_CONTENT = inlineJson;
}

/** File named by OPENCODE_CONFIG overlaid by inline OPENCODE_CONFIG_CONTENT (inline `experimental` replaces whole). */
export function readEffectiveOpenCodeConfig(env: NodeJS.ProcessEnv, silent = false): Record<string, unknown> {
  const file = env.OPENCODE_CONFIG ? readConfigFile(env.OPENCODE_CONFIG) : {};
  const inline = env.OPENCODE_CONFIG_CONTENT ? parseText(env.OPENCODE_CONFIG_CONTENT, 'OPENCODE_CONFIG_CONTENT') : {};
  const problems = [file.problem, inline.problem].filter((p): p is ConfigProblem => p !== undefined);
  emitNotices(problems.filter((p) => !reportedProblems.has(problemKey(p))), undefined, silent);
  return layerOver(file.config ?? {}, inline.config ?? {});
}
