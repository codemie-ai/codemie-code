/**
 * Read-only discovery of the user's OpenCode config layers. Nothing here writes a file.
 * Layer placement is pinned in opencode-layering.ts.
 */
import { statSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { homedir } from 'os';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { EXPERIMENTAL_MODE, LAYER_ORDER, type LayerId } from './opencode-layering.js';

const MAX_CONFIG_BYTES = 1024 * 1024;
const CONFIG_FILE_NAMES = ['opencode.json', 'opencode.jsonc'] as const;

export interface ConfigProblem {
  path: string;
  code: string;
  offset?: number;
  kind: 'malformed' | 'oversized' | 'unreadable';
}

export interface LayerConfig {
  layer: LayerId;
  source: string;
  config: Record<string, unknown>;
}

interface ReadResult {
  config?: Record<string, unknown>;
  problem?: ConfigProblem;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseText(text: string, path: string): ReadResult {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    return {
      problem: {
        path,
        kind: 'malformed',
        code: printParseErrorCode(errors[0].error),
        offset: errors[0].offset
      }
    };
  }
  if (!isRecord(value)) {
    return { problem: { path, kind: 'malformed', code: 'NotAnObject', offset: 0 } };
  }
  return { config: value };
}

/** stat first, regular files only, size capped. Absent files return an empty result. */
export function readConfigFile(path: string): ReadResult {
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return {};
    size = st.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    return { problem: { path, kind: 'unreadable', code: code ?? 'UNKNOWN' } };
  }
  if (size > MAX_CONFIG_BYTES) {
    return { problem: { path, kind: 'oversized', code: 'EFBIG' } };
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    return { problem: { path, kind: 'unreadable', code: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN' } };
  }
  return parseText(text, path);
}

/** Directories from the filesystem root down to `start` (farthest first). */
function ancestorsFarToNear(start: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(start);
  for (;;) {
    dirs.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs.reverse();
}

function readFirstInDir(dir: string, layer: LayerId, layers: LayerConfig[], problems: ConfigProblem[]): void {
  for (const name of CONFIG_FILE_NAMES) {
    const path = join(dir, name);
    const res = readConfigFile(path);
    if (res.problem) problems.push(res.problem);
    if (res.config) layers.push({ layer, source: path, config: res.config });
  }
}

export function readUserConfigLayers(
  env: NodeJS.ProcessEnv,
  cwd: string,
  homeDir: string = homedir()
): { layers: LayerConfig[]; problems: ConfigProblem[] } {
  const byLayer = new Map<LayerId, LayerConfig[]>();
  const problems: ConfigProblem[] = [];
  const collect = (layer: LayerId, fn: (out: LayerConfig[]) => void): void => {
    const out: LayerConfig[] = [];
    fn(out);
    byLayer.set(layer, out);
  };

  // OPENCODE_CONFIG_DIR replaces the global directory rather than adding a layer.
  collect('global', (out) => {
    if (env.OPENCODE_CONFIG_DIR) return;
    const base = env.XDG_CONFIG_HOME || join(homeDir, '.config');
    readFirstInDir(join(base, 'opencode'), 'global', out, problems);
  });

  collect('configDir', (out) => {
    if (env.OPENCODE_CONFIG_DIR) readFirstInDir(env.OPENCODE_CONFIG_DIR, 'configDir', out, problems);
  });

  collect('envFile', (out) => {
    if (!env.OPENCODE_CONFIG) return;
    const res = readConfigFile(env.OPENCODE_CONFIG);
    if (res.problem) problems.push(res.problem);
    if (res.config) out.push({ layer: 'envFile', source: env.OPENCODE_CONFIG, config: res.config });
  });

  const dirs = ancestorsFarToNear(cwd);
  collect('project', (out) => {
    for (const d of dirs) readFirstInDir(d, 'project', out, problems);
  });
  collect('dotOpencode', (out) => {
    for (const d of dirs) readFirstInDir(join(d, '.opencode'), 'dotOpencode', out, problems);
  });

  collect('inline', (out) => {
    const text = env.OPENCODE_CONFIG_CONTENT;
    if (!text) return;
    const res = parseText(text, 'OPENCODE_CONFIG_CONTENT');
    if (res.problem) problems.push(res.problem);
    if (res.config) out.push({ layer: 'inline', source: 'OPENCODE_CONFIG_CONTENT', config: res.config });
  });

  const layers = LAYER_ORDER.flatMap((id) => byLayer.get(id) ?? []);
  return { layers, problems };
}

export const MIN_SUBAGENT_DEPTH = 2;

/**
 * Valid depth is a non-negative whole number. Depth >= 2 is kept; anything else
 * (missing, invalid, placeholder strings, < 2) becomes 2. `raisedFrom` is set only
 * for a valid value below 2.
 */
export function normalizeDepth(value: unknown): { depth: number; raisedFrom?: number } {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    if (value >= MIN_SUBAGENT_DEPTH) return { depth: value };
    return { depth: MIN_SUBAGENT_DEPTH, raisedFrom: value };
  }
  return { depth: MIN_SUBAGENT_DEPTH };
}

/** Highest-ranked layer first. */
function descending(layers: LayerConfig[]): LayerConfig[] {
  return [...layers].reverse();
}

export function resolveExperimental(layers: LayerConfig[]): { experimental: Record<string, unknown>; raisedFrom?: number } {
  const ranked = descending(layers);
  // The highest layer that sets `experimental` at all wins, even if malformed (then it yields no options).
  const top = ranked.map((l) => l.config.experimental).find((e) => e !== undefined);
  const block = isRecord(top) ? top : undefined;
  let depthSource: unknown;
  if (EXPERIMENTAL_MODE === 'merge') {
    const withDepth = ranked
      .map((l) => l.config.experimental)
      .find((e) => isRecord(e) && 'subagent_depth' in e);
    depthSource = isRecord(withDepth) ? withDepth.subagent_depth : undefined;
  } else {
    depthSource = block?.subagent_depth;
  }
  const normalized = normalizeDepth(depthSource);
  // OpenCode 1.x reads the depth from a top-level `subagent_depth`, and the CLI-sent experimental
  // value overrides it there. Never lower the user's own top-level depth: send it as the floor.
  const topLevel = ranked.map((l) => l.config.subagent_depth).find((d) => typeof d === 'number' && Number.isInteger(d) && d >= 0) as number | undefined;
  const userWins = topLevel !== undefined && topLevel > normalized.depth;
  const depth = userWins ? topLevel : normalized.depth;
  const raisedFrom = userWins ? undefined : normalized.raisedFrom;
  return { experimental: { ...(block ?? {}), subagent_depth: depth }, ...(raisedFrom !== undefined && { raisedFrom }) };
}
