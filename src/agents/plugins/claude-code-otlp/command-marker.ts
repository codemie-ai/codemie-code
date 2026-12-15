/**
 * Hand-off between Claude Code's two prompt hooks, which run as separate processes.
 *
 * `UserPromptExpansion` fires only when Claude Code really expanded a prompt as a command, before
 * `UserPromptSubmit`, and both carry the same `prompt_id`. The expansion hook leaves an empty marker
 * file named after the session and prompt; the submit hook consumes it. A prompt such as
 * `/tmp is full` never expands, so it finds no marker and is not counted as a command.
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

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function markerDir(): string {
  return getCodemiePath('analytics', 'state', 'command-markers');
}

/** The marker's file name, or undefined when an id could escape the directory or is missing. */
function markerName(sessionId: string, promptId: string | undefined): string | undefined {
  if (typeof promptId !== 'string' || !SAFE_ID.test(promptId) || !SAFE_ID.test(sessionId)) {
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

/** True exactly once for a recorded, unexpired marker; false on any miss or error. Never throws. */
export async function consumeCommandExpansion(sessionId: string, promptId: string | undefined): Promise<boolean> {
  const name = markerName(sessionId, promptId);
  if (name === undefined) {
    return false;
  }
  const file = join(markerDir(), name);
  try {
    const info = await stat(file);
    if (isExpired(info.mtimeMs)) {
      await unlink(file);
      return false;
    }
    await unlink(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[claude-code-otlp] could not read command marker', ...sanitizeLogArgs({ error: String(error) }));
    }
    return false;
  }
}
