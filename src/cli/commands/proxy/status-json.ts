/**
 * Versioned JSON payload builder for `codemie proxy status --json` (schemaVersion 1).
 *
 * Emits additive structured `schemaVersion`, `destination`, and `claudeOtlp` fields for both running and stopped
 * states while preserving all existing top-level keys (`status`, `apiKey`, `url`, `port`, `profile`, `project`,
 * `version`, `uptimeSec`). Never leaks secret header values from `ingestHeaders`.
 */
import { readBackgroundChoice } from '@/agents/core/analytics-destination/stored-destination.js';
import { codemieDestination } from '../shared/analytics-collection/destination.js';
import { readClaudeOtlpStatusSummary, type ClaudeOtlpStatusSummary } from './connectors/claude-code-otlp.js';
import type { DaemonState } from './daemon-manager.js';

export const PROXY_STATUS_SCHEMA_VERSION = 1;

export interface ProxyStatusDestination {
  kind: 'ingest' | 'profile' | 'local-folder' | 'none';
  ingestUrl?: string;
  project?: string;
  receiverAssignsOwner?: boolean;
  flushIntervalSeconds?: number;
}

export interface ProxyStatusJson {
  schemaVersion: typeof PROXY_STATUS_SCHEMA_VERSION;
  status: 'healthy' | 'unhealthy' | 'stopped';
  destination: ProxyStatusDestination;
  claudeOtlp: ClaudeOtlpStatusSummary;
  apiKey?: string;
  url?: string;
  port?: number;
  profile?: string;
  project?: string;
  version?: string | null;
  uptimeSec?: number;
}

export async function buildStatusDestination(state: DaemonState | null): Promise<ProxyStatusDestination> {
  const choice = await readBackgroundChoice();
  if (choice.kind === 'ingest') {
    return {
      kind: 'ingest',
      ingestUrl: choice.value.ingestUrl,
      ...(choice.value.project !== undefined && { project: choice.value.project }),
      receiverAssignsOwner: choice.value.receiverAssignsOwner,
      ...(choice.value.flushIntervalSeconds !== undefined && {
        flushIntervalSeconds: choice.value.flushIntervalSeconds,
      }),
    };
  }
  if (choice.kind === 'project') {
    return {
      kind: 'profile',
      ...(choice.value.project ? { project: choice.value.project } : {}),
    };
  }
  if (choice.kind === 'local-folder') {
    return { kind: 'local-folder' };
  }
  if (choice.kind === 'none') {
    const dest = await codemieDestination(choice);
    if (dest?.kind === 'profile') {
      return {
        kind: 'profile',
        ...(state?.project ? { project: state.project } : {}),
      };
    }
    if (state && state.mode !== 'local' && state.mode !== 'ingest' && state.profile) {
      return {
        kind: 'profile',
        ...(state.project ? { project: state.project } : {}),
      };
    }
  }
  return { kind: 'none' };
}

export async function buildStoppedStatusJson(): Promise<ProxyStatusJson> {
  const [destination, claudeOtlp] = await Promise.all([
    buildStatusDestination(null),
    readClaudeOtlpStatusSummary(),
  ]);
  return {
    schemaVersion: PROXY_STATUS_SCHEMA_VERSION,
    status: 'stopped',
    destination,
    claudeOtlp,
  };
}

export async function buildRunningStatusJson(params: {
  healthy: boolean;
  state: DaemonState;
  apiKey: string;
  uptimeSec: number;
}): Promise<ProxyStatusJson> {
  const { healthy, state, apiKey, uptimeSec } = params;
  const [destination, claudeOtlp] = await Promise.all([
    buildStatusDestination(state),
    readClaudeOtlpStatusSummary(),
  ]);
  return {
    schemaVersion: PROXY_STATUS_SCHEMA_VERSION,
    status: healthy ? 'healthy' : 'unhealthy',
    destination,
    claudeOtlp,
    apiKey,
    url: state.url,
    port: state.port,
    profile: state.profile,
    ...(state.project && { project: state.project }),
    version: state.version ?? null,
    uptimeSec,
  };
}
