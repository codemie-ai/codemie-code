/** Which hook commands and `env` values of Claude Code's settings are CodeMie's, and the settings without them. */

import { isAbsolute, resolve } from 'node:path';
import { isSamePath } from '@/utils/paths.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import {
  CODEMIE_ANALYTICS_PROJECT_FILTER_ENV,
  parseAllowlist,
} from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import type { ClaudeSettings } from './claude-code-otlp.js';

export interface HookEntry {
  type: string;
  command: string;
  async?: boolean;
  timeout?: number;
  [key: string]: unknown;
}

export interface HookGroup {
  matcher?: string;
  hooks: unknown[];
  [key: string]: unknown;
}

// CODEMIE_ANALYTICS_PROJECT_FILTER_ENV is deliberately not listed here: its value is managed per scope, not fixed.
export const CODEMIE_ENV_KEYS = [
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER',
  'OTEL_TRACES_EXPORTER',
  'OTEL_LOG_TOOL_DETAILS',
] as const;

// Every CODEMIE_ENV_KEYS member except the two daemon-derived ones (their
// value embeds the live proxy URL/gateway key, so it can't be a fixed literal).
type FixedCodemieEnvKey = Exclude<
  (typeof CODEMIE_ENV_KEYS)[number],
  'OTEL_EXPORTER_OTLP_ENDPOINT' | 'OTEL_EXPORTER_OTLP_HEADERS'
>;

// Fixed values for every non-daemon-derived key — lets disconnect recognize
// "codemie's own value" without a live daemon.
//
// A full Record, not Partial + `as` cast: a future key missing its value
// here is now a compile error, not a silent runtime gap.
//
// Exported: a session-proxy launch's per-launch `--settings` env carries the same fixed set (exporters included).
export const CODEMIE_ENV_FIXED_VALUES: Readonly<Record<FixedCodemieEnvKey, string>> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_TRACES_EXPORTER: 'otlp',
  OTEL_LOG_TOOL_DETAILS: '1',
};

/**
 * Values a PRIOR CodeMie version wrote for a fixed key whose default has since changed —
 * kept here so `isCodemieOwnedEnvValue` (and hence the conflict check and disconnect's
 * strip) keeps recognizing them as codemie's own, letting a reconnect migrate the value
 * to today's default with no `--overwrite`, and a disconnect still clean it up.
 */
const CODEMIE_ENV_HISTORICAL_VALUES: Partial<Record<FixedCodemieEnvKey, readonly string[]>> = {
  OTEL_EXPORTER_OTLP_PROTOCOL: ['http/protobuf'],
};

export function isHistoricalCodemieValue(key: string, value: string): boolean {
  return (
    (CODEMIE_ENV_HISTORICAL_VALUES as Partial<Record<string, readonly string[]>>)[key]?.includes(value) ?? false
  );
}

/**
 * True if `value` is (still) codemie's own value for `key`, without a live
 * daemon — matched by fixed suffix/prefix for the two daemon-derived keys,
 * by fixed literal for the rest. `value` is `unknown` since settings are
 * user-edited JSON.
 *
 * ENDPOINT and HEADERS each require the OTHER to also look like codemie's
 * own (via `env`) — neither half alone is distinctive enough. `env` must
 * be a pre-mutation snapshot or the pairing check breaks mid-pass.
 */
export function isCodemieOwnedEnvValue(
  key: (typeof CODEMIE_ENV_KEYS)[number],
  value: unknown,
  env: Record<string, unknown>
): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  if (key === 'OTEL_EXPORTER_OTLP_ENDPOINT') {
    if (!value.endsWith('/v1/analytics/otlp')) {
      return false;
    }
    const headers = env.OTEL_EXPORTER_OTLP_HEADERS;
    return typeof headers === 'string' && headers.startsWith('Authorization=Bearer ');
  }
  if (key === 'OTEL_EXPORTER_OTLP_HEADERS') {
    if (!value.startsWith('Authorization=Bearer ')) {
      return false;
    }
    const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
    return typeof endpoint === 'string' && endpoint.endsWith('/v1/analytics/otlp');
  }
  return CODEMIE_ENV_FIXED_VALUES[key] === value || isHistoricalCodemieValue(key, value);
}

export const CODEMIE_COMMAND_MARKER = `hook --agent ${CLAUDE_CODE_OTLP_AGENT_NAME}`;

/**
 * True if a single hook entry is one codemie itself would write (matched
 * by the command marker). Deliberately the finest granularity checked for
 * destructive ops — a hook GROUP may mix our command with the user's own.
 */
export function isHookEntry(h: unknown): h is HookEntry {
  return typeof h === 'object' && h !== null && typeof (h as HookEntry).command === 'string';
}

export function isHookGroup(group: unknown): group is HookGroup {
  return typeof group === 'object' && group !== null && Array.isArray((group as HookGroup).hooks);
}

export function isCodemieCommand(h: unknown): boolean {
  return isHookEntry(h) && h.command.includes(CODEMIE_COMMAND_MARKER);
}

/**
 * True if a hook GROUP contains at least one codemie-owned command. Used only
 * for the "have we already touched this file before" backup heuristic in the
 * connect path — safe at group granularity since it's purely informational
 * (whether to snapshot a backup), never destructive.
 */
export function groupContainsCodemieCommand(group: unknown): boolean {
  return isHookGroup(group) && group.hooks.some(isCodemieCommand);
}

/**
 * Strips our own command(s) out of each hook group for one event: a group
 * left with foreign commands keeps them (plus matcher/extra fields); a
 * group that was ours only is dropped; malformed entries pass through.
 * Shared by the connect and disconnect paths.
 */
export function stripCodemieCommandsFromGroups(existingGroups: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const group of existingGroups) {
    if (!isHookGroup(group)) {
      result.push(group);
      continue;
    }
    const remainingCommands = group.hooks.filter((h) => !isCodemieCommand(h));
    if (remainingCommands.length > 0) {
      result.push({ ...group, hooks: remainingCommands });
    }
  }
  return result;
}

interface StripCodemieManagedContentResult {
  stripped: ClaudeSettings;
  removedHookCommands: boolean;
  removedEnvKeys: boolean;
}

/**
 * Returns `existing` with every codemie-owned hook command and env key
 * removed, leaving only what the user owns. Rebuilds a missing backup
 * without re-copying our own writes, and computes what disconnect writes back.
 *
 * No live-daemon exact-match fallback for env values: the daemon's default
 * gateway key is a fixed, non-secret string, so an exact match alone could
 * misclassify a collector reusing it. The structural pairing check in
 * isCodemieOwnedEnvValue is rotation-invariant and already covers every
 * case codemie itself can produce.
 */
export function stripCodemieManagedContent(existing: ClaudeSettings): StripCodemieManagedContentResult {
  let removedHookCommands = false;
  const hooks: Record<string, unknown> = {};
  for (const [eventName, entries] of Object.entries(existing.hooks ?? {})) {
    if (!Array.isArray(entries)) {
      hooks[eventName] = entries;
      continue;
    }
    if (entries.some(groupContainsCodemieCommand)) {
      removedHookCommands = true;
    }
    const remainingGroups = stripCodemieCommandsFromGroups(entries);
    if (remainingGroups.length > 0) {
      hooks[eventName] = remainingGroups;
    }
  }

  const env: Record<string, string> = { ...(existing.env ?? {}) };
  // A snapshot taken BEFORE the loop below starts deleting keys from `env`.
  // isCodemieOwnedEnvValue's HEADERS check reads its sibling ENDPOINT key —
  // if we instead read the mutating `env`, ENDPOINT (checked earlier in
  // CODEMIE_ENV_KEYS order) could already be deleted by the time HEADERS is
  // checked, breaking the pairing check depending on iteration order.
  const originalEnv = existing.env ?? {};
  let removedEnvKeys = false;
  // Only strip a CODEMIE_ENV_KEYS entry whose VALUE is actually ours — a
  // foreign value that merely reuses one of our keys (e.g. the user's own
  // OTEL_EXPORTER_OTLP_ENDPOINT, or a coincidentally-matching
  // CLAUDE_CODE_ENABLE_TELEMETRY='1') must survive both the backup snapshot
  // and the disconnect result. Key-presence alone is not ownership.
  for (const key of CODEMIE_ENV_KEYS) {
    if (key in env && isCodemieOwnedEnvValue(key, env[key], originalEnv)) {
      removedEnvKeys = true;
      delete env[key];
    }
  }
  // No fixed literal to compare (value is a per-scope list), so gate on it
  // being a well-formed allowlist instead of presence alone — same
  // ownership-by-value principle as CODEMIE_ENV_KEYS above.
  if (CODEMIE_ANALYTICS_PROJECT_FILTER_ENV in env && parseAllowlist(env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).kind !== 'invalid') {
    removedEnvKeys = true;
    delete env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV];
  }
  // A local install writes the absolute home its hooks run with; another home's value, or a relative one CodeMie never
  // writes, is not this one's to remove.
  const home = process.env.CODEMIE_HOME;
  if (home && typeof env.CODEMIE_HOME === 'string' && isAbsolute(env.CODEMIE_HOME) && isSamePath(env.CODEMIE_HOME, resolve(home))) {
    removedEnvKeys = true;
    delete env.CODEMIE_HOME;
  }

  const stripped: ClaudeSettings = { ...existing };
  if (Object.keys(hooks).length > 0) {
    stripped.hooks = hooks;
  } else {
    delete stripped.hooks;
  }
  if (Object.keys(env).length > 0) {
    stripped.env = env;
  } else {
    delete stripped.env;
  }

  return { stripped, removedHookCommands, removedEnvKeys };
}
