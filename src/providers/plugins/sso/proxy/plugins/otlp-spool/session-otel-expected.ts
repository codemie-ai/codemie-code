import { readFile } from 'node:fs/promises';
import { OTEL_EXPECTING_AGENT_NAMES } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { streamFile } from './spool-paths.js';

/** Positive results only: the wait is bounded and a positive result cannot flip back. */
const expectedCache = new Map<string, true>();

/** Drop the cached result for a session (session removed, or its id reused). */
export function forgetSessionOtelExpected(sessionId: string): void {
  expectedCache.delete(sessionId);
}

/**
 * Whether OTEL is expected for a session, from the agent names in its whole hooks file (not from
 * the cursor, so an already-sent prefix cannot hide the agent). A line with no readable string
 * `agentName` counts as expected, as does a listed agent. A missing or empty file is not expected.
 */
export async function sessionOtelExpected(sessionId: string): Promise<boolean> {
  if (expectedCache.has(sessionId)) return true;
  let content: string;
  try {
    content = await readFile(streamFile(sessionId, 'hooks'), 'utf8');
  } catch {
    return false;
  }
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    if (lineExpectsOtel(line)) {
      expectedCache.set(sessionId, true);
      return true;
    }
  }
  return false;
}

function lineExpectsOtel(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    const name = parsed !== null && typeof parsed === 'object' ? (parsed as { agentName?: unknown }).agentName : undefined;
    return typeof name !== 'string' || OTEL_EXPECTING_AGENT_NAMES.includes(name);
  } catch {
    return true;
  }
}
