/**
 * Data loader for analytics - reads JSONL metric files
 * Uses core MetricDelta type from src/metrics/types.ts
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { join } from 'path';
import type { MetricDelta } from '../../../agents/core/metrics/types.js';
import type { AnalyticsFilter } from './types.js';
import { getCodemiePath } from '../../../utils/paths.js';
import { agentMatchesAnalyticsFilter } from './cost/codex-agent.js';
import { SESSION_ORIGIN } from '../../../agents/core/session/types.js';
import type { ParsedSession } from '../../../agents/core/session/BaseSessionAdapter.js';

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
 * Session start event (special record type)
 * Not part of MetricDelta, but stored in same JSONL file
 */
export interface SessionStartEvent {
  recordId: string;
  type: 'session_start';
  timestamp: number;
  codeMieSessionId: string;
  agentName: string;
  syncStatus: string;
  data: {
    provider: string;
    workingDirectory: string;
    startTime: number;
  };
}

/**
 * Session end event (special record type)
 */
export interface SessionEndEvent {
  recordId: string;
  type: 'session_end';
  timestamp: number;
  codeMieSessionId: string;
  agentName: string;
  syncStatus: string;
  data: {
    endTime: number;
    duration: number;
    totalTurns: number;
  };
}

/**
 * Turn event (intermediate record type for backward compatibility)
 */
interface TurnEvent {
  recordId: string;
  type: 'turn';
  timestamp: number | string;
  codeMieSessionId: string;
  agentSessionId: string;
  agentName: string;
  syncStatus: string;
  data: {
    turnNumber: number;
    model: string;
  };
}

/**
 * Tool call event (intermediate record type)
 */
interface ToolCallEvent {
  recordId: string;
  type: 'tool_call';
  timestamp: number | string;
  codeMieSessionId: string;
  agentSessionId?: string;
  agentName: string;
  syncStatus: string;
  data: {
    toolCall: {
      id: string;
      name: string;
      timestamp: number;
      status: 'success' | 'error';
      input: Record<string, unknown>;
      output?: unknown;
      error?: string;
      fileOperation?: {
        type: 'read' | 'write' | 'edit' | 'delete';
        path: string;
        language?: string;
        format?: string;
        linesAdded?: number;
        linesRemoved?: number;
        linesModified?: number;
      };
    };
  };
}

/**
 * Union type for all JSONL record types
 */
type MetricsRecord = MetricDelta | SessionStartEvent | SessionEndEvent | TurnEvent | ToolCallEvent | { type: string };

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

/** A session record the loader read and left out because its content is broken: its absolute path and why. */
export interface LeftOutRecord {
  file: string;
  reason: 'agent_name_not_text' | 'unparsable';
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

/** Whether the file was last written at or after `from` (any time when unset); false when its mtime cannot be read. */
function writtenSince(file: string, from: Date | undefined): boolean {
  try {
    const mtime = statSync(file).mtimeMs;
    return from === undefined || mtime >= from.getTime();
  } catch {
    return false;
  }
}

/** Suffix of the ownership sidecars written by `writeOwnershipMarker` (session-origin-audit.ts). */
const MARKER_FILE_SUFFIX = '-codemie-marker.json';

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
   * Load all sessions with optional filtering
   */
  loadSessions(filter?: AnalyticsFilter): RawSessionData[] {
    return this.readSessions(filter).sessions;
  }

  /**
   * The sessions `filter` selects, and the session records left out because their content was read and is broken,
   * sorted by path. A broken record is listed only when its file still exists and was last written at or after
   * `filter.fromDate` (when set); a record whose file does not open, skipped before its read, rejected by the filter, or
   * resumed outside CodeMie is not listed.
   */
  readSessions(filter?: AnalyticsFilter): { sessions: RawSessionData[]; leftOut: LeftOutRecord[] } {
    const sessions: RawSessionData[] = [];
    const leftOut: LeftOutRecord[] = [];

    try {
      const files = readdirSync(this.sessionsDir);

      // Find all .json files (session metadata). Ownership sidecars (`<id>-codemie-marker.json`)
      // live in the same directory but carry no session fields, so they are not sessions.
      const sessionFiles = files.filter(
        f => f.endsWith('.json') && !f.includes('_metrics') && !f.endsWith(MARKER_FILE_SUFFIX)
      );
      const seenSessionIds = new Set<string>();

      for (const sessionFile of sessionFiles) {
        const read = this.readListedFile(sessionFile, seenSessionIds, filter);
        if (read === null) continue;
        if ('reason' in read) leftOut.push(read);
        else sessions.push(read);
      }
    } catch {
      // Sessions directory doesn't exist or can't be read
      return { sessions: [], leftOut: [] };
    }

    return { sessions, leftOut: leftOut.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)) };
  }

  /**
   * One listed session file: the session `filter` selects, the broken record to list (written at or after
   * `filter.fromDate` when set), or null when the file yields neither. Adds the session id of a file it goes on to load to
   * `seenSessionIds`.
   */
  private readListedFile(
    sessionFile: string,
    seenSessionIds: Set<string>,
    filter?: AnalyticsFilter
  ): RawSessionData | LeftOutRecord | null {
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

    const sessionData = this.loadSession(sessionId);
    if (sessionData !== null && 'reason' in sessionData) {
      return writtenSince(sessionData.file, filter?.fromDate) ? sessionData : null;
    }
    if (!sessionData || !this.matchesFilter(sessionData, rekeyed ? { ...filter, sessionId: undefined } : filter)) {
      return null;
    }
    return sessionData;
  }

  /**
   * Load a single session's records: the session; a {@link LeftOutRecord} for a record that was read and whose content
   * cannot be parsed, is not a JSON object (a number, a string, an array, `null`), or whose `agentName` is not text; null for a session resumed outside CodeMie or a record whose file
   * does not open (gone since the listing, held by another process, denied).
   */
  private loadSession(sessionId: string): RawSessionData | LeftOutRecord | null {
    const sessionFile = this.resolveSessionPath(sessionId, '.json');
    const metricsFile = this.resolveSessionPath(sessionId, '_metrics.jsonl');

    let raw: string;
    try {
      raw = readFileSync(sessionFile, 'utf-8');
    } catch {
      // A record that does not open is not known to be broken: a session's end renames it, another process can hold it.
      return null;
    }

    try {
      const sessionMetadata = JSON.parse(raw);
      if (typeof sessionMetadata !== 'object' || sessionMetadata === null || Array.isArray(sessionMetadata)) {
        return { file: sessionFile, reason: 'unparsable' };
      }

      // A confirmed external-resume session must never surface in analytics. Its own
      // metrics upload is already skipped (hook.ts / SessionSyncer), but cost-enrichment
      // independently re-derives token usage from the correlated transcript for reports —
      // without this check that would resurrect the session via the aggregator's
      // zero-delta/real-cost keepSessionIds exception. See EPMCDME-12992.
      if (sessionMetadata.origin === SESSION_ORIGIN.EXTERNAL_RESUME) {
        return null;
      }

      // A record whose agentName is present and not a string is left out, as an unparsable one is.
      const { agentName } = sessionMetadata;
      if (agentName !== null && agentName !== undefined && typeof agentName !== 'string') {
        return { file: sessionFile, reason: 'agent_name_not_text' };
      }

      // Create synthetic start event from session metadata
      // Note: gitBranch is stored per-delta, not per-session
      const startEvent: SessionStartEvent = {
        recordId: sessionId,
        type: 'session_start',
        timestamp: sessionMetadata.startTime,
        codeMieSessionId: sessionId,
        agentName: sessionMetadata.agentName,
        syncStatus: 'synced',
        data: {
          provider: sessionMetadata.provider,
          workingDirectory: sessionMetadata.workingDirectory,
          startTime: sessionMetadata.startTime
        }
      };

      // Create synthetic end event if session is completed
      let endEvent: SessionEndEvent | undefined;
      if (sessionMetadata.status === 'completed' && sessionMetadata.endTime) {
        endEvent = {
          recordId: `${sessionId}-end`,
          type: 'session_end',
          timestamp: sessionMetadata.endTime,
          codeMieSessionId: sessionId,
          agentName: sessionMetadata.agentName,
          syncStatus: 'synced',
          data: {
            endTime: sessionMetadata.endTime,
            duration: sessionMetadata.endTime - sessionMetadata.startTime,
            totalTurns: 0 // Will be calculated from deltas
          }
        };
      }

      const deltas: MetricDelta[] = [];

      // Read metrics JSONL file if it exists
      try {
        const content = readFileSync(metricsFile, 'utf-8');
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
      } catch {
        // Metrics file doesn't exist or can't be read - that's okay, session might have no metrics yet
      }

      return { sessionId, startEvent, endEvent, deltas, agentSessionFile: recordTranscriptPath(sessionMetadata) };
    } catch {
      return { file: sessionFile, reason: 'unparsable' };
    }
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
    if (filter.projectPattern) {
      const workingDir = startEvent.data.workingDirectory || '';
      if (!this.matchesProjectPattern(workingDir, filter.projectPattern)) {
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
   */
  private matchesProjectPattern(projectPath: string, pattern: string): boolean {
    if (!pattern) {
      return true;
    }

    const normalizedPath = projectPath.toLowerCase();
    const normalizedPattern = pattern.toLowerCase();

    // Exact match
    if (normalizedPath === normalizedPattern) {
      return true;
    }

    // Basename match
    const basename = projectPath.split('/').pop()?.toLowerCase() || '';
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
