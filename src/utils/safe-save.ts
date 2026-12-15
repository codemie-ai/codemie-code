import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, unlinkSync } from 'node:fs';
import { link, lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable, type TransformCallback, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CodeMieError, ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

const TRAPPED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** What `link` fails with where the file system cannot hard-link, as opposed to a target that exists. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);

/** The exit code of a run stopped by a signal. */
export const EXIT_INTERRUPTED = 130;

/** A file this run created, identified so cleanup never removes a file that replaced it. */
export interface CreatedFile {
  path: string;
  dev: number;
  ino: number;
}

/** The bytes to save, and how many the sender said it would send. */
export interface SaveSource {
  stream: Readable;
  contentLength?: number;
}

export interface SaveOptions {
  /** Replace whatever is at the target, a link itself included. */
  force: boolean;
  signal?: AbortSignal;
  /**
   * The files this run has created and not handed over yet (the temporary file, and the reservation
   * where links are unsupported): added on creation, dropped once committed or removed. A forced exit
   * removes what is left.
   */
  created?: Set<CreatedFile>;
}

export interface SignalTrap {
  signal: AbortSignal;
  readonly interrupted: boolean;
  release(): void;
}

/** The target already exists: a save without `force` never replaces it. */
export class TargetExistsError extends ConfigurationError {
  readonly target: string;

  constructor(target: string) {
    super(`${target} already exists. Pass --force to replace it.`);
    this.name = 'TargetExistsError';
    this.target = target;
  }
}

/** The sender sent a different number of bytes than its content length. */
export class DownloadSizeMismatchError extends CodeMieError {
  constructor(expected: number, received: number) {
    super(`The download is incomplete: expected ${expected} bytes, received ${received}. Nothing was saved.`);
    this.name = 'DownloadSizeMismatchError';
  }
}

/** Whether a file name is empty, `.` or `..`, or holds a separator or a control character. */
export function isUnsafeName(name: string): boolean {
  return (
    name === '' ||
    name === '.' ||
    name === '..' ||
    /[\\/]/.test(name) ||
    [...name].some((ch) => ch.charCodeAt(0) < 0x20)
  );
}

/** Whether a file name is portable: no leading dot, no ':', and not a Windows device name. */
export function isPortableName(name: string): boolean {
  return !name.startsWith('.') && !name.includes(':') && !WINDOWS_DEVICE.test(name);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Create `file` exclusively: an existing file or link at that path is refused, never followed. */
async function createExclusive(file: string): Promise<{ handle: FileHandle; created: CreatedFile }> {
  const handle = await open(file, 'wx');
  try {
    const { dev, ino } = await handle.stat();
    return { handle, created: { path: file, dev, ino } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Remove a file this run created, unless something else has replaced it since. */
async function removeCreated(file: CreatedFile | null): Promise<void> {
  if (!file) return;
  try {
    const st = await lstat(file.path);
    if (st.dev === file.dev && st.ino === file.ino) {
      await unlink(file.path);
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      logger.debug('Save cleanup failed', ...sanitizeLogArgs({ path: file.path, code: errorCode(error) }));
    }
  }
}

/**
 * {@link removeCreated} for a forced exit, which cannot wait: synchronous, and silent, as the process is
 * about to end.
 */
export function removeCreatedSync(file: CreatedFile): void {
  try {
    const st = lstatSync(file.path);
    if (st.dev === file.dev && st.ino === file.ino) unlinkSync(file.path);
  } catch {
    // Already gone, or no longer ours.
  }
}

/** Refuse a target that exists, a link (dangling or not) included, before a byte is read. */
async function assertAbsent(target: string): Promise<void> {
  try {
    await lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  throw new TargetExistsError(target);
}

async function reserveTarget(target: string): Promise<CreatedFile> {
  try {
    const { handle, created } = await createExclusive(target);
    await handle.close();
    return created;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new TargetExistsError(target);
    throw error;
  }
}

function byteCounter(limit: number | undefined, onBytes: (bytes: number) => void): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      bytes += chunk.length;
      onBytes(bytes);
      if (limit !== undefined && bytes > limit) {
        callback(new DownloadSizeMismatchError(limit, bytes));
        return;
      }
      callback(null, chunk);
    },
  });
}

async function waitClosed(stream: Writable | null): Promise<void> {
  if (stream && !stream.closed) {
    await once(stream, 'close').catch(() => undefined);
  }
}

/** Pipe the source into `sink` through the byte counter; the count must match a given content length. */
async function writeCounted(source: SaveSource, sink: Writable, signal?: AbortSignal): Promise<number> {
  let bytes = 0;
  const counter = byteCounter(source.contentLength, (n) => {
    bytes = n;
  });
  await pipeline(source.stream, counter, sink, signal ? { signal } : {});
  if (source.contentLength !== undefined && bytes !== source.contentLength) {
    throw new DownloadSizeMismatchError(source.contentLength, bytes);
  }
  return bytes;
}

/** Where links are unsupported: reserve the target exclusively, then rename the temporary file over it. */
async function commitReserved(temp: CreatedFile, target: string, created?: Set<CreatedFile>): Promise<void> {
  const reservation = await reserveTarget(target);
  created?.add(reservation);
  try {
    await rename(temp.path, target);
  } catch (error) {
    await removeCreated(reservation);
    throw error;
  } finally {
    created?.delete(reservation);
  }
}

/**
 * Give the finished temporary file the target's name. With `force` a rename replaces whatever is there.
 * Without it a hard link commits it, so a file that appeared at the target during the transfer is
 * refused, never replaced; where links are unsupported an exclusive reservation does the same.
 */
async function commit(temp: CreatedFile, target: string, opts: SaveOptions): Promise<void> {
  if (opts.force) {
    await rename(temp.path, target);
    return;
  }
  try {
    await link(temp.path, target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST') throw new TargetExistsError(target);
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw error;
    logger.debug('Hard link unsupported; committing through a reservation', ...sanitizeLogArgs({ code }));
    await commitReserved(temp, target, opts.created);
    return;
  }
  // The target names the saved file now; the temporary name is no longer needed.
  await removeCreated(temp);
}

/**
 * Stream `source` into a temporary file in the target's directory, then commit it to `target` and return
 * the byte count. Without `force` an existing target, a link included, is refused before a byte is read
 * and never written through. On failure or abort the files this save created are removed.
 */
export async function saveStream(source: SaveSource, target: string, opts: SaveOptions): Promise<number> {
  let temp: CreatedFile | null = null;
  let sink: Writable | null = null;
  try {
    opts.signal?.throwIfAborted();
    if (!opts.force) await assertAbsent(target);
    const tempPath = path.join(path.dirname(target), `.codemie-download-${randomBytes(6).toString('hex')}.tmp`);
    const exclusive = await createExclusive(tempPath);
    temp = exclusive.created;
    opts.created?.add(temp);
    sink = exclusive.handle.createWriteStream(); // owns and closes the handle

    const bytes = await writeCounted(source, sink, opts.signal);
    await waitClosed(sink);
    await commit(temp, target, opts);
    opts.created?.delete(temp);
    temp = null;
    return bytes;
  } catch (error) {
    source.stream.destroy();
    sink?.destroy();
    await waitClosed(sink);
    await removeCreated(temp);
    if (temp) opts.created?.delete(temp);
    throw error;
  }
}

/**
 * The first SIGINT/SIGTERM/SIGHUP aborts the transfer; a repeated one runs `onForcedExit` (which removes
 * the files this run created) and exits at once with {@link EXIT_INTERRUPTED}.
 */
export function trapSignals(onForcedExit: () => void = () => undefined): SignalTrap {
  const controller = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      onForcedExit();
      process.exit(EXIT_INTERRUPTED);
    }
    logger.debug(`[safe-save] ${signal} received; aborting the transfer`);
    controller.abort();
  };
  for (const s of TRAPPED_SIGNALS) process.on(s, onSignal);
  return {
    signal: controller.signal,
    get interrupted(): boolean {
      return controller.signal.aborted;
    },
    release(): void {
      for (const s of TRAPPED_SIGNALS) process.removeListener(s, onSignal);
    },
  };
}
