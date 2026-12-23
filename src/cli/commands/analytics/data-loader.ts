/**
 * Data loader for analytics - reads JSONL metric files
 * Uses core MetricDelta type from src/metrics/types.ts
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import type { MetricDelta } from '../../../agents/core/metrics/types.js';
import type { AnalyticsFilter } from './types.js';
import { getCodemiePath, normalizePathSeparators } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { getErrorMessage } from '@/utils/errors.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { agentMatchesAnalyticsFilter } from './cost/codex-agent.js';
import { SESSION_ORIGIN } from '../../../agents/core/session/types.js';
import type { ParsedSession } from '../../../agents/core/session/BaseSessionAdapter.js';
import type {
  LeftOutRecord,
  MetricsRecord,
  SessionEndEvent,
  SessionMetadata,
  SessionStartEvent,
} from './session-records.js';

export type { LeftOutRecord, SessionEndEvent, SessionStartEvent } from './session-records.js';

/**
 * Private hand-off between native discovery and report-time enrichment.
 * Symbol keys are intentionally omitted by JSON serialization, so raw transcript messages
 * cannot leak into analytics payloads or report exports.
 */
export const INTERNAL_PARSED_FAMILY: unique symbol = Symbol('analytics.parsedFamily');

export interface InternalParsedFamilyCapture {
  parsed: ParsedSession;
  capturedAt: number;
}

/**
 * Raw session data loaded from JSONL files
 */
export interface RawSessionData {
  sessionId: string;
  startEvent?: SessionStartEvent;
  endEvent?: SessionEndEvent;
  deltas: MetricDelta[];
  /**
   * Native agent log path used for cost pricing. Resolved either from a
   * native-discovered session (which carries its log path directly) or from a
   * CodeMie-tracked session's `correlation.agentSessionFile`. When present, the
   * cost enricher prices from this path directly instead of re-reading the
   * ~/.codemie/sessions correlation file (which its bare-UUID lookup misses for
   * `completed_`-prefixed metadata).
   */
  agentSessionFile?: string;
  /** Internal native-log snapshot; never serialized into report data. */
  [INTERNAL_PARSED_FAMILY]?: InternalParsedFamilyCapture;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A record's transcript: `correlation.agentSessionFile`, or `runtimeCheckpoint.transcriptPath` when that file
 * does not exist and this one does (a Claude Desktop session that switched folder).
 */
export function recordTranscriptPath(record: {
  correlation?: { agentSessionFile?: string };
  runtimeCheckpoint?: { transcriptPath?: string };
}): string | undefined {
  const agentSessionFile = record.correlation?.agentSessionFile;
  const transcriptPath = record.runtimeCheckpoint?.transcriptPath;
  if ((!agentSessionFile || !existsSync(agentSessionFile)) && transcriptPath && existsSync(transcriptPath)) {
    return transcriptPath;
  }
  return agentSessionFile;
}

/** `--session <id>` matches the whole id, and a full UUID also matches its generations `<uuid>-<gen>`. */
export function matchesSessionIdFilter(sessionId: string, filterId: string): boolean {
  return sessionId === filterId || (UUID_PATTERN.test(filterId) && sessionId.startsWith(`${filterId}-`));
}

/** Suffix of the ownership sidecars written by `writeOwnershipMarker` (session-origin-audit.ts). */
const MARKER_FILE_SUFFIX = '-codemie-marker.json';

/**
 * A session's metadata, or `null` when it is left out: a file that could not be opened (not named — a healthy record
 * may be held by another process for a moment), a content that is not a JSON object or whose `agentName` is present
 * and not text (added to `leftOut`), or a confirmed external-resume session.
 */
function readSessionMetadata(path: string, leftOut: LeftOutRecord[]): SessionMetadata | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    leftOut.push({ path, reason: 'unparsable', message: 'not a JSON object' });
    return null;
  }
  const metadata = parsed as SessionMetadata;
  // A confirmed external-resume session must never surface in analytics. Its own
  // metrics upload is already skipped (hook.ts / SessionSyncer), but cost-enrichment
  // independently re-derives token usage from the correlated transcript for reports —
  // without this check that would resurrect the session via the aggregator's
  // zero-delta/real-cost keepSessionIds exception. See EPMCDME-12992.
  if (metadata.origin === SESSION_ORIGIN.EXTERNAL_RESUME) {
    return null;
  }
  const agentName: unknown = metadata.agentName;
  if (agentName !== null && agentName !== undefined && typeof agentName !== 'string') {
    leftOut.push({ path, reason: 'agent-name', message: 'its agentName is not text' });
    return null;
  }
  return metadata;
}

/** The synthetic start event of a session's metadata (gitBranch is stored per-delta, not per-session). */
function startEventOf(sessionId: string, metadata: SessionMetadata): SessionStartEvent {
  return {
    recordId: sessionId,
    type: 'session_start',
    timestamp: metadata.startTime,
    codeMieSessionId: sessionId,
    agentName: metadata.agentName,
    syncStatus: 'synced',
    data: {
      provider: metadata.provider,
      workingDirectory: metadata.workingDirectory,
      startTime: metadata.startTime
    }
  };
}

/** The synthetic end event of a completed session's metadata; none for a session not completed. */
function endEventOf(sessionId: string, metadata: SessionMetadata): SessionEndEvent | undefined {
  if (metadata.status !== 'completed' || !metadata.endTime) {
    return undefined;
  }
  return {
    recordId: `${sessionId}-end`,
    type: 'session_end',
    timestamp: metadata.endTime,
    codeMieSessionId: sessionId,
    agentName: metadata.agentName,
    syncStatus: 'synced',
    data: {
      endTime: metadata.endTime,
      duration: metadata.endTime - metadata.startTime,
      totalTurns: 0 // Will be calculated from deltas
    }
  };
}

/** The MetricDelta records of a session's metrics JSONL file; none when the file does not exist or can't be read. */
function readDeltas(metricsFile: string): MetricDelta[] {
  const deltas: MetricDelta[] = [];
  let content: string;
  try {
    content = readFileSync(metricsFile, 'utf-8');
  } catch {
    // Session might have no metrics yet
    return deltas;
  }
  const lines = content.trim().split('\n').filter(line => line.trim());
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as MetricsRecord;

      // The _metrics.jsonl files contain direct MetricDelta records
      // Check if it has the MetricDelta structure (recordId, sessionId, syncStatus)
      if ('recordId' in record && 'sessionId' in record && 'syncStatus' in record && !('type' in record)) {
        deltas.push(record as MetricDelta);
      }
    } catch {
      // Skip malformed lines
      continue;
    }
  }
  return deltas;
}

/**
 * Load all metric files from ~/.codemie/sessions/
 */
export class MetricsDataLoader {
  private sessionsDir: string;

  constructor(sessionsDir?: string) {
    this.sessionsDir = sessionsDir || getCodemiePath('sessions');
  }

  /** Whether the record file is a `/clear` generation re-keyed from `filterId` (its `originSessionId`). */
  private isRekeyedFrom(sessionFile: string, filterId: string): boolean {
    if (!UUID_PATTERN.test(filterId)) return false;
    try {
      const raw = readFileSync(join(this.sessionsDir, sessionFile), 'utf-8');
      // Most files never name the id: skip the parse for them
      if (!raw.includes(filterId)) return false;
      return (JSON.parse(raw) as { originSessionId?: string }).originSessionId === filterId;
    } catch {
      return false;
    }
  }

  /**
   * Load all sessions with optional filtering. A session record whose content is broken is left out and named in
   * the answer's `leftOut`; one whose file could not be opened, or whose build throws, is left out and not named.
   * A sessions folder that does not exist answers no sessions; one that cannot be listed for any other reason throws.
   */
  loadSessions(filter?: AnalyticsFilter): RawSessionData[] & { leftOut?: LeftOutRecord[] } {
    const sessions: RawSessionData[] & { leftOut?: LeftOutRecord[] } = [];
    const leftOut: LeftOutRecord[] = [];

    let files: string[];
    try {
      files = readdirSync(this.sessionsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    // Find all .json files (session metadata). Ownership sidecars (`<id>-codemie-marker.json`)
    // live in the same directory but carry no session fields, so they are not sessions.
    const sessionFiles = files.filter(
      f => f.endsWith('.json') && !f.includes('_metrics') && !f.endsWith(MARKER_FILE_SUFFIX)
    );
    const seenSessionIds = new Set<string>();

    for (const sessionFile of sessionFiles) {
      const sessionData = this.sessionOfFile(sessionFile, filter, seenSessionIds, leftOut);
      if (sessionData) sessions.push(sessionData);
    }

    if (leftOut.length > 0) sessions.leftOut = leftOut;
    return sessions;
  }

  /** The session of one metadata file, or `null` when the filter or a duplicate id skips it or it is left out. */
  private sessionOfFile(
    sessionFile: string,
    filter: AnalyticsFilter | undefined,
    seenSessionIds: Set<string>,
    leftOut: LeftOutRecord[]
  ): RawSessionData | null {
    // Extract session ID from filename. `hook.ts` renames `<id>.json` to
    // `completed_<id>.json` on SessionEnd — strip that prefix so filtering
    // and the returned sessionId always use the bare UUID (matches the
    // fallback pattern in src/cli/commands/log/reader.ts).
    const sessionId = sessionFile.replace('.json', '').replace(/^completed_/, '');

    // Skip if filtering by session ID (a UUID also selects its `/clear` generations `<uuid>-<gen>`, and the
    // generations re-keyed under a fresh id to stay in the delivery queue, which name it as `originSessionId`)
    const rekeyed = !!filter?.sessionId && !matchesSessionIdFilter(sessionId, filter.sessionId) && this.isRekeyedFrom(sessionFile, filter.sessionId);
    if (filter?.sessionId && !rekeyed && !matchesSessionIdFilter(sessionId, filter.sessionId)) {
      return null;
    }

    // Guard against a stale/active filename pair for the same id (e.g. an
    // interrupted, non-atomic hook.ts rename leaving both on disk at once) —
    // resolveSessionPath() would resolve both filenames to the same file, so
    // without this the session would be loaded and counted twice.
    if (seenSessionIds.has(sessionId)) {
      return null;
    }
    seenSessionIds.add(sessionId);

    let sessionData: RawSessionData | null;
    try {
      sessionData = this.loadSession(sessionId, leftOut);
    } catch (error) {
      // One session whose build throws is left out, not reported; the others and `leftOut` are kept.
      logger.debug(`[analytics] session ${sessionId} left out: its build failed`, ...sanitizeLogArgs({ err: getErrorMessage(error) }));
      return null;
    }
    if (!sessionData || !this.matchesFilter(sessionData, rekeyed ? { ...filter, sessionId: undefined } : filter)) {
      return null;
    }
    return sessionData;
  }

  /**
   * Load a single session's records; `null` for a session left out (a broken one is added to `leftOut`).
   */
  private loadSession(sessionId: string, leftOut: LeftOutRecord[]): RawSessionData | null {
    const metadata = readSessionMetadata(this.resolveSessionPath(sessionId, '.json'), leftOut);
    if (metadata === null) {
      return null;
    }
    return {
      sessionId,
      startEvent: startEventOf(sessionId, metadata),
      endEvent: endEventOf(sessionId, metadata),
      deltas: readDeltas(this.resolveSessionPath(sessionId, '_metrics.jsonl')),
      agentSessionFile: recordTranscriptPath(metadata),
    };
  }

  /**
   * Resolve a session-scoped file path from the bare sessionId: prefer the active
   * filename, fall back to the `completed_` prefix hook.ts renames it to on SessionEnd.
   */
  private resolveSessionPath(sessionId: string, suffix: string): string {
    const active = join(this.sessionsDir, `${sessionId}${suffix}`);
    if (existsSync(active)) {
      return active;
    }
    return join(this.sessionsDir, `completed_${sessionId}${suffix}`);
  }

  /**
   * Public filter check — apply the same criteria to externally-sourced sessions
   * (e.g. native-discovered ones) so all surfaces filter consistently.
   */
  public sessionMatchesFilter(sessionData: RawSessionData, filter?: AnalyticsFilter): boolean {
    return this.matchesFilter(sessionData, filter);
  }

  /**
   * Check if session matches filter criteria
   */
  private matchesFilter(sessionData: RawSessionData, filter?: AnalyticsFilter): boolean {
    if (!filter) {
      return true;
    }

    // Filter by session ID
    if (filter.sessionId && !matchesSessionIdFilter(sessionData.sessionId, filter.sessionId)) {
      return false;
    }

    const startEvent = sessionData.startEvent;
    if (!startEvent) {
      return false;
    }

    // Filter by agent name (a record without an agent name can never match a named agent)
    if (
      filter.agentName &&
      (typeof startEvent.agentName !== 'string' ||
        !agentMatchesAnalyticsFilter(startEvent.agentName, filter.agentName))
    ) {
      return false;
    }

    // Filter by project pattern
    if (filter.projectPattern?.length) {
      const workingDir = startEvent.data.workingDirectory || '';
      if (!filter.projectPattern.some((pattern) => this.matchesProjectPattern(workingDir, pattern))) {
        return false;
      }
    }

    // Filter by branch - check if any delta in this session matches the branch
    if (filter.branch) {
      const hasMatchingBranch = sessionData.deltas.some(delta => delta.gitBranch === filter.branch);
      if (!hasMatchingBranch) {
        return false;
      }
    }

    // Filter by date range
    if (filter.fromDate && startEvent.data.startTime < filter.fromDate.getTime()) {
      return false;
    }

    if (filter.toDate && startEvent.data.startTime > filter.toDate.getTime()) {
      return false;
    }

    return true;
  }

  /**
   * Check if project path matches pattern
   * Supports:
   * - Basename match: "codemie-code" matches "/path/to/codemie-code"
   * - Partial path: "codemie-ai/codemie-code" matches full path
   * - Full path match
   * `\` and `/` are the same separator in both, and the match ignores case.
   */
  private matchesProjectPattern(projectPath: string, pattern: string): boolean {
    if (!pattern) {
      return true;
    }

    const normalizedPath = normalizePathSeparators(projectPath).toLowerCase();
    const normalizedPattern = normalizePathSeparators(pattern).toLowerCase();

    // Exact match
    if (normalizedPath === normalizedPattern) {
      return true;
    }

    // Basename match
    const basename = normalizedPath.split('/').pop() || '';
    if (basename === normalizedPattern) {
      return true;
    }

    // Partial path match
    if (normalizedPath.includes(normalizedPattern)) {
      return true;
    }

    // Path segment match
    const patternSegments = normalizedPattern.split('/').filter(s => s);
    const pathSegments = normalizedPath.split('/').filter(s => s);

    if (patternSegments.length > 0) {
      for (let i = 0; i <= pathSegments.length - patternSegments.length; i++) {
        let match = true;
        for (let j = 0; j < patternSegments.length; j++) {
          if (pathSegments[i + j] !== patternSegments[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          return true;
        }
      }
    }

    return false;
  }
}
