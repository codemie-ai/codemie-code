import { open, readFile, stat } from 'node:fs/promises';
import { CodeMieError } from '@/utils/errors.js';
import { streamFile, type SpoolStream } from './spool-paths.js';
import { hookEventProjectNames, hookEventReduced } from './session-project.js';

/* Read-only spool file helpers; callers that need consistency hold the session lock. */

export async function hooksFileState(sessionId: string): Promise<{ exists: boolean; size: number }> {
  try {
    return { exists: true, size: (await stat(streamFile(sessionId, 'hooks'))).size };
  } catch {
    return { exists: false, size: 0 };
  }
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Like `fileExists`, but only a missing file is absent: a file whose stat fails otherwise counts as there (fail closed). */
export async function fileMayExist(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Range-read everything after `cursor`, up to `end` when given. Never touches the acknowledged prefix. */
export async function readRange(
  sessionId: string,
  stream: SpoolStream,
  cursor: number,
  end?: number
): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(streamFile(sessionId, stream), 'r');
  } catch {
    return null; // missing file => nothing pending
  }
  try {
    const { size: fileSize } = await handle.stat();
    const size = end === undefined ? fileSize : Math.min(fileSize, end);
    if (size <= cursor) return null; // drained
    const buffer = Buffer.allocUnsafe(size - cursor);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor);
    return bytesRead > 0 ? buffer.subarray(0, bytesRead) : null;
  } finally {
    await handle.close();
  }
}

/** The bytes `[from, to)` of a stream file, all of them: throws when the file cannot be opened or ends before `to`. */
export async function readExactRange(sessionId: string, stream: SpoolStream, from: number, to: number): Promise<Buffer> {
  const handle = await open(streamFile(sessionId, stream), 'r');
  try {
    const buffer = Buffer.alloc(to - from);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, from + filled);
      if (bytesRead === 0) throw new CodeMieError(`the ${stream} spool file ends before the range to read`);
      filled += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

/** Project names of every hook on disk, acknowledged prefix included. Malformed lines are skipped. */
export async function readHookProjectNames(sessionId: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(streamFile(sessionId, 'hooks'), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const names: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const { hookEvent } = JSON.parse(line) as { hookEvent: string };
      names.push(...hookEventProjectNames(JSON.parse(hookEvent)));
    } catch {
      // unusable record: carries no usable project
    }
  }
  return names;
}

/** True when any hook on disk (acknowledged prefix included) carries the reduction stamp. Malformed lines are skipped. */
export async function readHookReduction(sessionId: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(streamFile(sessionId, 'hooks'), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const { hookEvent } = JSON.parse(line) as { hookEvent: string };
      if (hookEventReduced(JSON.parse(hookEvent))) return true;
    } catch {
      // unusable record: carries no decision
    }
  }
  return false;
}
