import { readFile, stat } from 'node:fs/promises';
import { OTEL_EXPECTING_AGENT_NAMES } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { streamFile } from './spool-paths.js';

/** Positive results: the wait is bounded and a positive result cannot flip back. */
const expectedCache = new Set<string>();
/** Negative results, valid while the hooks file keeps the same size and mtime. */
const notExpectedCache = new Map<string, string>();

/**
 * Whether OTEL is expected for a session, from the agent names in its whole hooks file (not from
 * the cursor, so an already-sent prefix cannot hide the agent). A line marked `otel: false` is not
 * expected. A line with no readable string `agentName` counts as expected, as does a listed agent.
 * A missing or empty file is not expected; any other read error keeps the wait and is never cached.
 *
 * Only complete lines are read: the last line may be another process's append still in flight
 * (`appendSpool` locks inside one process only) or torn by a crash, and half a line must not decide
 * the session, least of all stick in `expectedCache`. A file holding nothing but an unfinished line
 * keeps the wait for this tick and is not cached.
 */
export async function sessionOtelExpected(sessionId: string): Promise<boolean> {
  if (expectedCache.has(sessionId)) return true;
  const path = streamFile(sessionId, 'hooks');
  let fingerprint: string;
  let content: string;
  try {
    const info = await stat(path);
    fingerprint = `${info.size}:${info.mtimeMs}`;
    if (notExpectedCache.get(sessionId) === fingerprint) return false;
    content = await readFile(path, 'utf8');
  } catch (error) {
    return !isMissing(error);
  }
  const complete = content.slice(0, content.lastIndexOf('\n') + 1);
  if (complete.trim() === '' && content.trim() !== '') return true;
  for (const line of complete.split('\n')) {
    if (line.trim() === '') continue;
    if (lineExpectsOtel(line)) {
      expectedCache.add(sessionId);
      notExpectedCache.delete(sessionId);
      return true;
    }
  }
  notExpectedCache.set(sessionId, fingerprint);
  return false;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function lineExpectsOtel(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== 'object') return true;
    const { agentName, otel } = parsed as { agentName?: unknown; otel?: unknown };
    if (otel === false) return false;
    return typeof agentName !== 'string' || OTEL_EXPECTING_AGENT_NAMES.includes(agentName);
  } catch {
    return true;
  }
}
