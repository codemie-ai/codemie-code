/**
 * Single analytics gate for Claude Code OTLP: combines the new CodeMie-owned preferences
 * (disabled flag, project exclusions) with the existing `~/.claude/settings.json` allowlist.
 * `ClaudeCodeOtlpPlugin.isTracked()` delegates to this — the sole choke point
 * `OtlpAgentAdapter.processOtlpEvent` already guarantees runs before the daemon, SSO, and any
 * spool write, so every rule here inherits that invariant for free.
 */

import type { CollectionPolicy } from '@/agents/core/types.js';
import { isProjectTracked, readAllowlistState } from './claude-code-otlp.allowlist.js';
import { isProjectExcluded, readClaudeAnalyticsPreferences } from './claude-code-otlp.preferences.js';

export type ClaudeAnalyticsGateReason =
  | 'tracked'
  | 'preferences-corrupt'
  | 'disabled'
  | 'project-excluded'
  | 'not-in-allowlist'
  | 'allowlist-unresolved';

export interface ClaudeAnalyticsGateDecision {
  tracked: boolean;
  reason: ClaudeAnalyticsGateReason;
}

/**
 * `policy`: the hook's collection policy. One that always tracks (a session-proxy session: the launch itself asked for
 * the analytics) is tracked whatever the developer's filters say; the decision is the policy's, asked here.
 */
export async function evaluateClaudeAnalyticsGate(
  cwd: string | undefined,
  policy?: Pick<CollectionPolicy, 'alwaysTracked'>
): Promise<ClaudeAnalyticsGateDecision> {
  if (policy?.alwaysTracked?.() === true) {
    return { tracked: true, reason: 'tracked' };
  }
  const preferences = await readClaudeAnalyticsPreferences();
  if (preferences.kind === 'corrupt') {
    return { tracked: false, reason: 'preferences-corrupt' };
  }
  if (!preferences.value.enabled) {
    return { tracked: false, reason: 'disabled' };
  }
  if (await isProjectExcluded(cwd, preferences.value.excludedProjects)) {
    return { tracked: false, reason: 'project-excluded' };
  }
  const allowlist = await readAllowlistState();
  // A list that cannot be read, or a hook with no folder to match against a non-empty list, is not the developer's
  // filter: the local mode leaves no exclusion mark for it. On the path to a backend a session already recorded is
  // still stopped (`onUntrackedHook`).
  if (allowlist.kind === 'invalid' || (allowlist.kind === 'valid' && allowlist.paths.length > 0 && !cwd)) {
    return { tracked: false, reason: 'allowlist-unresolved' };
  }
  if (!(await isProjectTracked(cwd, allowlist))) {
    return { tracked: false, reason: 'not-in-allowlist' };
  }
  return { tracked: true, reason: 'tracked' };
}
