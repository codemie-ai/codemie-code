/**
 * The OTLP files `codemie analytics sync run` delivers beside the JSON report: the analytics folder's sessions whose
 * newest file was written inside the window, as OTLP JSON Lines files built to at most {@link OTLP_FILE_BUILD_BYTES},
 * each one or more gzip members one after another; a single line between that and {@link MAX_EXPORT_BYTES} is a file of
 * its own, one above the limit is left out and named. A session is read and compressed one chunk of lines at a time.
 */
import { readdir, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { AnalyticsSessionLeftOutError, ExportTooLargeError } from '@/utils/errors.js';
import { forEachChunk } from '@/utils/line-chunks.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import {
  FOLDER_STREAMS,
  MOVING_SUFFIX,
  analyticsFolderRoot,
  folderFileName,
  folderSessionIdOf,
} from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { setUserEmail } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/hook-record-format.js';
import { MAX_LOOKBACK_DAYS } from './config-store.js';
import { errorMessage } from './redact.js';
import { MAX_EXPORT_BYTES, OTLP_FILE_BUILD_BYTES } from './targets/webhook-target.js';
import type { SyncFiles } from './types.js';
import { DAY_MS, type SyncWindow } from './window.js';

const NEWLINE = 0x0a;
/** How many sessions left out the run's line names per list before `and <k> more`. */
const LEFT_OUT_SHOWN = 3;
const gzipAsync = promisify(gzip);

/** The two sizes: what a file is built to, and what a single line's file may reach before it is left out. */
export interface OtlpFileCaps {
  build: number;
  max: number;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  });
}

/**
 * The lines as gzip members no larger than `caps.build`: whole when it fits, else halved at a line until it
 * does; a single line keeps a member up to `caps.max` and throws `ExportTooLargeError` above it.
 */
async function compressedPieces(bytes: Buffer, caps: OtlpFileCaps): Promise<Buffer[]> {
  const compressed = await gzipAsync(bytes);
  if (compressed.length <= caps.build) return [compressed];
  const middle = bytes.lastIndexOf(NEWLINE, Math.floor(bytes.length / 2));
  const cut = middle >= 0 && middle < bytes.length - 1 ? middle + 1 : bytes.indexOf(NEWLINE) + 1;
  if (cut <= 0 || cut >= bytes.length) {
    if (compressed.length <= caps.max) return [compressed];
    throw new ExportTooLargeError(compressed.length, caps.max);
  }
  return [...(await compressedPieces(bytes.subarray(0, cut), caps)), ...(await compressedPieces(bytes.subarray(cut), caps))];
}

/**
 * The files of `pieces` in order, each one or more gzip members one after another: consecutive pieces joined while the
 * file stays within `caps.build`; a piece alone above `caps.build` (one line) is a file of its own.
 */
function packFiles(pieces: Buffer[], caps: OtlpFileCaps): Buffer[] {
  const files: Buffer[] = [];
  let start = 0;
  while (start < pieces.length) {
    let end = start + 1;
    let size = pieces[start].length;
    while (end < pieces.length && size + pieces[end].length <= caps.build) size += pieces[end++].length;
    files.push(end - start === 1 ? pieces[start] : Buffer.concat(pieces.slice(start, end)));
    start = end;
  }
  return files;
}

/**
 * `OTLP files built without <n> session(s)<note>: …` naming the sessions of one list, each with its error: the first
 * {@link LEFT_OUT_SHOWN} and how many more when `shorten`, else every one.
 */
function leftOutText(sessions: string[], note: string, shorten: boolean): string {
  const shownCount = shorten ? LEFT_OUT_SHOWN : sessions.length;
  const shown = sessions.slice(0, shownCount).join(', ');
  const more = sessions.length > shownCount ? `, and ${sessions.length - shownCount} more` : '';
  return `OTLP files built without ${sessions.length} session${sessions.length === 1 ? '' : 's'}${note}: ${shown}${more}`;
}

/**
 * The session's gzip pieces, every export request line naming `email` as its resources' `user.email`; none when it is
 * being moved (checked before and after the read), outside the window or has no whole line yet. Each stream is read up
 * to its size at the `stat` in chunks, each chunk's whole lines compressed into pieces of their own; the bytes after its
 * last newline are left for a later run. The window is judged by the newest mtime of the streams whose `stat` answered.
 * A `stat` or a read that fails other than by being gone rethrows its error while the session holds the marker —
 * inside the window, that newest mtime less than the largest lookback ({@link MAX_LOOKBACK_DAYS}) before the window's end
 * (the run's start); otherwise, no stream answering included, it throws `AnalyticsSessionLeftOutError`. A session inside
 * the window with a stream that is not a regular file throws `AnalyticsSessionLeftOutError`; a line above `caps.max`
 * throws `ExportTooLargeError`.
 */
async function sessionPieces(root: string, sessionId: string, window: SyncWindow, email: string, caps: OtlpFileCaps): Promise<Buffer[]> {
  const marker = join(root, sessionId + MOVING_SUFFIX);
  if (await exists(marker)) return [];
  const names = FOLDER_STREAMS.map((stream) => folderFileName(sessionId, stream));
  let statError: unknown;
  const infos = await Promise.all(
    names.map((name) =>
      stat(join(root, name)).catch((err: NodeJS.ErrnoException): null => {
        if (err.code !== 'ENOENT') statError ??= err;
        return null;
      })
    )
  );
  const newest = Math.max(...infos.filter((info): info is Stats => info !== null).map((info) => info.mtimeMs));
  const inside = newest >= window.from.getTime() && newest <= window.to.getTime();
  const holds = inside && window.to.getTime() - newest < MAX_LOOKBACK_DAYS * DAY_MS;
  const failure = (err: unknown): unknown => (holds ? err : new AnalyticsSessionLeftOutError(errorMessage(err)));
  if (statError !== undefined) throw failure(statError);
  if (!inside) return [];
  names.forEach((name, i) => {
    if (infos[i] !== null && !infos[i].isFile()) throw new AnalyticsSessionLeftOutError(`${name} is not a file`);
  });

  const pieces: Buffer[] = [];
  for (const [i, name] of names.entries()) {
    const info = infos[i];
    if (info === null) continue;
    try {
      await forEachChunk(join(root, name), 0, info.size, async (lines, unfinished) => {
        if (unfinished) return;
        const text = lines.map((line) => setUserEmail(line, email) ?? line).join('\n') + '\n';
        pieces.push(...(await compressedPieces(Buffer.from(text, 'utf-8'), caps)));
      });
    } catch (err) {
      if (err instanceof ExportTooLargeError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw failure(err);
    }
  }
  if (await exists(marker)) return [];
  return pieces;
}

/**
 * The OTLP files of the analytics folder for `window`, named `<baseName>.otlp.jsonl.gz` or
 * `<baseName>.part-NN-of-MM.otlp.jsonl.gz`; `null` when the folder does not exist or nothing was built, left out or
 * unread. Sessions in id order; the others are built either way. A session whose file cannot be read while it holds the
 * marker is named in `warning` (the marker stays; the first three and how many more). `leftOut` names, joined by `; `,
 * every session with a line above `caps.max`, then the sessions left out without the marker kept for them — a stream
 * that is not a regular file, or a `stat` or read that fails in a session outside the window or as old as the largest
 * lookback (the first three and how many more). A folder that cannot be listed throws.
 */
export async function buildOtlpFiles(
  input: { window: SyncWindow; email: string; baseName: string },
  caps: OtlpFileCaps = { build: OTLP_FILE_BUILD_BYTES, max: MAX_EXPORT_BYTES }
): Promise<SyncFiles | null> {
  const { window, email, baseName } = input;
  const root = analyticsFolderRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  const sessionIds = [...new Set(names.map(folderSessionIdOf).filter((id): id is string => id !== undefined))].sort();
  const pieces: Buffer[] = [];
  const leftOut: string[] = [];
  const notKept: string[] = [];
  const notRead: string[] = [];
  for (const sessionId of sessionIds) {
    try {
      pieces.push(...(await sessionPieces(root, sessionId, window, email, caps)));
    } catch (err) {
      logger.debug('[analytics-sync] session left out', ...sanitizeLogArgs({ sessionId, err: errorMessage(err) }));
      const list = err instanceof ExportTooLargeError ? leftOut : err instanceof AnalyticsSessionLeftOutError ? notKept : notRead;
      list.push(`${sessionId} (${errorMessage(err)})`);
    }
  }
  if (pieces.length === 0 && leftOut.length === 0 && notKept.length === 0 && notRead.length === 0) return null;
  const files = pieces.length === 0 ? [] : packFiles(pieces, caps);

  const width = Math.max(2, String(files.length).length);
  const part = (k: number) => `part-${String(k).padStart(width, '0')}-of-${String(files.length).padStart(width, '0')}.`;
  const built: SyncFiles = files.map((bytes, i) => ({
    fileName: `${baseName}.${files.length === 1 ? '' : part(i + 1)}otlp.jsonl.gz`,
    bytes,
    contentType: 'application/gzip',
  }));
  if (notRead.length > 0) built.warning = leftOutText(notRead, ', the marker stays and the next run tries them again', true);
  // A line no run can build is named whole: the run's line is the one place it is reported. A session left out without
  // the marker kept for it is named at every run that meets it — while it is inside the window for a stream that is not
  // a regular file or a read that fails, for as long as the `stat` fails for a `stat` — so its list is shortened.
  const leftOutTexts = [
    ...(leftOut.length > 0 ? [leftOutText(leftOut, '', false)] : []),
    ...(notKept.length > 0 ? [leftOutText(notKept, ', the marker is not kept for them', true)] : []),
  ];
  if (leftOutTexts.length > 0) built.leftOut = leftOutTexts.join('; ');
  return built;
}
