/**
 * The records of `~/.codemie/sessions/`: a session's metadata file, the special records stored beside its metric
 * deltas, and a record the loader leaves out.
 */

import type { MetricDelta } from '@/agents/core/metrics/types.js';

/** A session's metadata file, `<id>.json` or `completed_<id>.json`, as the loader reads it. */
export interface SessionMetadata {
  startTime: number;
  endTime?: number;
  status?: string;
  agentName: string;
  provider: string;
  workingDirectory: string;
  origin?: string;
  correlation?: { agentSessionFile?: string };
  runtimeCheckpoint?: { transcriptPath?: string };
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
 * A session metadata file the loader leaves out because its content is broken: `unparsable` — not JSON or not an
 * object; `agent-name` — its `agentName` is present and not text. `message` is the CLI's own words, never the record's
 * content or a parser's message.
 */
export interface LeftOutRecord {
  path: string;
  reason: 'agent-name' | 'unparsable';
  message: string;
}
