/**
 * The records a session's JSONL metric files hold, and what the loader hands on from them.
 */

import type { MetricDelta } from '../../../agents/core/metrics/types.js';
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
export type MetricsRecord = MetricDelta | SessionStartEvent | SessionEndEvent | TurnEvent | ToolCallEvent | { type: string };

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
