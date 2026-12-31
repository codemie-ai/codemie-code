import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getCodemiePath } from '../../../utils/paths.js';
import { logger } from '../../../utils/logger.js';
import { SESSION_ORIGIN } from './types.js';

/** Agent names whose session records hold Claude Code native ids. */
const CLAUDE_AGENT_NAMES = new Set(['claude', 'claude-acp']);

/** Prefix of session files renamed on SessionEnd (`completed_<id>[-<generation>].json`). */
const COMPLETED_PREFIX = 'completed_';

export interface SessionRecordFile {
  sessionId?: string;
  agentName?: string;
  origin?: string;
  correlation?: { agentSessionId?: string };
  sync?: {
    conversations?: {
      conversationId?: string;
      historyIndexByConversation?: Record<string, unknown>;
    };
  };
}

export interface ResumeSessionMatch {
  /**
   * False when no session record matches the id, or when only records of confirmed external
   * resumes do: those still give the native id, but never make the session CodeMie's.
   */
  owned: boolean;
  /** Native Claude id to pass to `claude -r`; absent when the record has no usable native id. */
  nativeId?: string;
  /** `sessionId` of the matched record. */
  codemieSessionId?: string;
}

export interface LoadedRecord {
  fileName: string;
  record: SessionRecordFile;
  mtimeMs: number;
}

/** A record holds a Claude session unless it names another agent (older records name none). */
/** Records written before agent names were recorded are Claude's. */
function isClaudeAgentName(agentName: string | undefined): boolean {
  return !agentName || CLAUDE_AGENT_NAMES.has(agentName);
}

/** A native id is usable unless it is missing, 'unknown', or the placeholder equal to the CodeMie id. */
/** A record of a resume the user confirmed although CodeMie had not started the session. */
function isExternalResume(record: SessionRecordFile): boolean {
  return record.origin === SESSION_ORIGIN.EXTERNAL_RESUME;
}

function usableNativeId(record: SessionRecordFile): string | undefined {
  const native = record.correlation?.agentSessionId;
  if (!native || native === 'unknown' || native === record.sessionId) {
    return undefined;
  }
  return native;
}

/** The id analytics / `log list-sessions` show for a file: name minus `.json` and `completed_`. */
function displayedId(fileName: string): string {
  const base = fileName.slice(0, -'.json'.length);
  return base.startsWith(COMPLETED_PREFIX) ? base.slice(COMPLETED_PREFIX.length) : base;
}

/**
 * Ranking among records matching one CodeMie id: an exact displayed-id match (the
 * `<uuid>-<generation>` the user copied) first, then a record that has a usable native id,
 * then the most recently modified file.
 */
function isBetterMatch(candidate: LoadedRecord, current: LoadedRecord, resumeId: string): boolean {
  const candidateExact = displayedId(candidate.fileName) === resumeId;
  const currentExact = displayedId(current.fileName) === resumeId;
  if (candidateExact !== currentExact) return candidateExact;

  const candidateUsable = usableNativeId(candidate.record) !== undefined;
  const currentUsable = usableNativeId(current.record) !== undefined;
  if (candidateUsable !== currentUsable) return candidateUsable;

  return candidate.mtimeMs > current.mtimeMs;
}

export function loadRecords(dir: string): LoadedRecord[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter(
      (f) =>
        f.endsWith('.json') &&
        !f.endsWith('_metrics.json') &&
        !f.endsWith('-codemie-marker.json'),
    );
  } catch {
    return [];
  }

  const records: LoadedRecord[] = [];
  for (const fileName of files) {
    try {
      const path = join(dir, fileName);
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (parsed === null || typeof parsed !== 'object') {
        logger.debug(`[session-ownership] Skipping non-object session file: ${fileName}`);
        continue;
      }
      records.push({
        fileName,
        record: parsed as SessionRecordFile,
        mtimeMs: statSync(path).mtimeMs,
      });
    } catch {
      logger.debug(`[session-ownership] Skipping unreadable session file: ${fileName}`);
    }
  }
  return records;
}

/**
 * Resolve an id given to `--resume` against local session records.
 *
 * Accepts either the native Claude id (matches `correlation.agentSessionId`) or the CodeMie
 * session id shown by `codemie analytics` / `codemie log` (matches `record.sessionId` or the
 * displayed file id, which may carry a `-<generation>` suffix). A native-id match wins.
 * Only Claude records are considered for either kind of id.
 */
export function resolveClaudeResumeSession(
  resumeId: string,
  sessionsDir?: string,
): ResumeSessionMatch {
  return resolveResumeSession(resumeId, isClaudeAgentName, sessionsDir);
}

/**
 * {@link resolveClaudeResumeSession} for any agent: only the records whose agent name
 * `isAgentName` accepts are considered.
 */
export function resolveResumeSession(
  resumeId: string,
  isAgentName: (agentName: string | undefined) => boolean,
  sessionsDir?: string,
): ResumeSessionMatch {
  const records = loadRecords(sessionsDir ?? getCodemiePath('sessions'));

  const agentRecords = records.filter(({ record }) => isAgentName(record.agentName));

  const nativeMatches = agentRecords.filter(
    ({ record }) => usableNativeId(record) === resumeId,
  );
  if (nativeMatches.length > 0) {
    const ownMatch = nativeMatches.find(({ record }) => !isExternalResume(record));
    return {
      owned: ownMatch !== undefined,
      nativeId: resumeId,
      codemieSessionId: (ownMatch ?? nativeMatches[0]).record.sessionId,
    };
  }

  const match = matchCodemieRecords(agentRecords, resumeId);
  if (!match) {
    return { owned: false };
  }
  return {
    owned: match.owned,
    nativeId: usableNativeId(match.loaded.record),
    codemieSessionId: match.loaded.record.sessionId,
  };
}

/**
 * Pick the best record for a CodeMie session id (`sessionId` or displayed file id):
 * exact displayed id, then usable native id, then newest. `owned` is false for external resumes.
 */
export function matchCodemieRecords(
  records: LoadedRecord[],
  resumeId: string,
): { loaded: LoadedRecord; owned: boolean } | undefined {
  const matches = records.filter(
    ({ fileName, record }) =>
      record.sessionId === resumeId || displayedId(fileName) === resumeId,
  );
  if (matches.length === 0) {
    return undefined;
  }
  const best = matches.reduce((top, candidate) =>
    isBetterMatch(candidate, top, resumeId) ? candidate : top,
  );
  return { loaded: best, owned: !isExternalResume(best.record) };
}

export function scanSessionsForClaudeId(
  claudeSessionId: string,
  sessionsDir?: string,
): boolean {
  return resolveClaudeResumeSession(claudeSessionId, sessionsDir).owned;
}
