/**
 * Hand-off between Claude Code's two prompt hooks, which run as separate processes.
 *
 * `UserPromptExpansion` fires only when Claude Code really expanded a prompt as a command, and both
 * hooks carry the same `prompt_id`. The expansion hook leaves an empty marker file named after the
 * session and prompt; the submit hook consumes it. A prompt such as `/tmp is full` never expands, so
 * it finds no marker and is not counted as a command.
 *
 * Observed order (Claude Code, one `claude -p "/simplify hello"` run with logging hooks, bundled
 * command): `UserPromptExpansion` fired about 0.5 s before `UserPromptSubmit` with the same
 * `prompt_id`, and `/acme-bank is full` fired only `UserPromptSubmit`. Custom and project commands and
 * interactive mode were not observed. The expansion hook is registered as a normal blocking hook (not
 * `async`), so Claude Code is expected to wait for it, and the marker to be on disk before the submit hook
 * looks. The grace period (`graceMs`) is only a safety net in case the two ever overlap, which has not been
 * seen; past it, a missing marker fails closed to "not a command".
 *
 * The marker holds nothing (no prompt text, no command name), is removed when read, and expires
 * after a short TTL. Every failure reads as "no marker": the caller then treats the prompt as plain chat.
 */

import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

export const COMMAND_MARKER_TTL_MS = 10 * 60 * 1000;
/** How long the submit hook waits for a marker for a prompt that reads as a command. */
export const COMMAND_MARKER_GRACE_MS = 250;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const GRACE_POLL_MS = 50;

function markerDir(): string {
  return getCodemiePath('analytics', 'state', 'command-markers');
}

/** The marker's file name, or undefined when an id could escape the directory or is missing. */
function markerName(sessionId: string, promptId: string | undefined): string | undefined {
  if (typeof promptId !== 'string') {
    logger.debug('[claude-code-otlp] command marker skipped: the hook carries no prompt_id');
    return undefined;
  }
  if (!SAFE_ID.test(promptId) || !SAFE_ID.test(sessionId)) {
    logger.debug('[claude-code-otlp] command marker skipped: session_id or prompt_id has an unexpected shape');
    return undefined;
  }
  return `${sessionId}.${promptId}`;
}

function isExpired(mtimeMs: number): boolean {
  return Date.now() - mtimeMs > COMMAND_MARKER_TTL_MS;
}

async function sweepExpired(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    try {
      const info = await stat(join(dir, name));
      if (isExpired(info.mtimeMs)) {
        await unlink(join(dir, name));
      }
    } catch {
      // Gone already, or not ours to remove: the sweep is best-effort.
    }
  }
}

/** Marks the prompt as a real command expansion. Never throws. */
export async function recordCommandExpansion(sessionId: string, promptId: string | undefined): Promise<void> {
  const name = markerName(sessionId, promptId);
  if (name === undefined) {
    return;
  }
  try {
    const dir = markerDir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), '');
    await sweepExpired(dir);
  } catch (error) {
    logger.debug('[claude-code-otlp] could not record command marker', ...sanitizeLogArgs({ error: String(error) }));
  }
}

/**
 * True exactly once for a recorded, unexpired marker; false on any miss or error. Never throws.
 * A marker that was found but cannot be removed still counts as found (the removal is logged, and the
 * next sweep of expired markers deletes it): it was there, so the prompt is a command.
 * With `graceMs`, a miss is retried until that long has passed, for an expansion hook that is still
 * writing its marker when the submit hook looks.
 */
export async function consumeCommandExpansion(
  sessionId: string,
  promptId: string | undefined,
  options: { graceMs?: number } = {},
): Promise<boolean> {
  const name = markerName(sessionId, promptId);
  if (name === undefined) {
    return false;
  }
  const file = join(markerDir(), name);
  const deadline = Date.now() + Math.max(0, options.graceMs ?? 0);
  for (;;) {
    const found = await takeMarker(file);
    if (found || Date.now() >= deadline) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, GRACE_POLL_MS));
  }
}

async function takeMarker(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    // The marker was there: a file that cannot be removed now is swept later, it is not a miss.
    await unlink(file).catch((error: unknown) => {
      logger.debug('[claude-code-otlp] could not remove command marker', ...sanitizeLogArgs({ error: String(error) }));
    });
    return !isExpired(info.mtimeMs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[claude-code-otlp] could not read command marker', ...sanitizeLogArgs({ error: String(error) }));
    }
    return false;
  }
}
