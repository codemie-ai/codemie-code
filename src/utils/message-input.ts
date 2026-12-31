/**
 * Message text input for `assistants chat`: read it from a file or from stdin.
 *
 * Both readers cap the input in bytes while reading, so an oversized message is refused
 * before it is held in memory. Neither trims nor rejects empty text; the caller decides.
 */

import { open, stat } from 'fs/promises';
import { isUtf8 } from 'buffer';
import { logger } from '@/utils/logger.js';
import { ConfigurationError } from '@/utils/errors.js';

const READ_CHUNK_BYTES = 64 * 1024;

export interface ReadMessageStdinOptions {
  maxBytes: number;
  idleTimeoutMs: number;
  isTTY: boolean;
  /** Defaults to process.stdin; tests inject a stream. */
  stream?: NodeJS.ReadableStream;
}

/**
 * Read UTF-8 message text from a regular file, refusing anything over maxBytes.
 */
export async function readMessageFile(path: string, maxBytes: number): Promise<string> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw toFileError(error, path);
  }
  if (!info.isFile()) {
    throw notRegularFileError(path);
  }
  if (info.size > maxBytes) {
    throw capError(maxBytes);
  }

  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    throw toFileError(error, path);
  }

  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
      if (total > maxBytes) {
        // The file grew after stat; stop reading rather than trust the earlier size.
        throw capError(maxBytes);
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    logger.debug('Read message file', { path, bytes: total });
    return decodeText(Buffer.concat(chunks), `file ${path}`);
  } finally {
    await handle.close();
  }
}

/**
 * Read UTF-8 message text from stdin, refusing anything over maxBytes and giving up
 * after idleTimeoutMs without data. Decodes once at the end so split characters survive.
 */
export function readMessageStdin(opts: ReadMessageStdinOptions): Promise<string> {
  const { maxBytes, idleTimeoutMs, isTTY } = opts;

  if (isTTY) {
    return Promise.reject(
      new ConfigurationError(
        'stdin is a terminal, so there is no message to read. Pipe the text in, or use --message-file <path>.'
      )
    );
  }

  const stream = opts.stream ?? process.stdin;
  const closable = stream as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };

  if (closable.readableEnded === true || closable.destroyed === true) {
    return Promise.reject(
      new ConfigurationError(
        'stdin is already closed, so there is no message to read. Pipe the text in, or use --message-file <path>.'
      )
    );
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };

    const fail = (error: Error): void => {
      cleanup();
      stream.pause();
      reject(error);
    };

    const armIdleTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        fail(
          new ConfigurationError(
            `No message received on stdin after ${idleTimeoutMs / 1000} seconds. Pipe the text in, or use --message-file <path>.`
          )
        );
      }, idleTimeoutMs);
    };

    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buffer.byteLength;
      if (total > maxBytes) {
        fail(capError(maxBytes));
        return;
      }
      chunks.push(buffer);
      armIdleTimer();
    };

    const onEnd = (): void => {
      cleanup();
      logger.debug('Read message from stdin', { bytes: total });
      try {
        resolve(decodeText(Buffer.concat(chunks), 'stdin'));
      } catch (error) {
        reject(error);
      }
    };

    const onError = (error: Error): void => {
      fail(new ConfigurationError(`Cannot read message from stdin: ${error.message}`));
    };

    // 'close' without a prior 'end' means the producer went away mid-message.
    // A normal finish removes this listener in onEnd before 'close' is emitted.
    const onClose = (): void => {
      fail(
        new ConfigurationError(
          'stdin closed before the message was complete. Pipe the text in, or use --message-file <path>.'
        )
      );
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
    armIdleTimer();
  });
}

/** Strict UTF-8 decode minus a leading BOM; NUL is refused because ASCII-only UTF-16 would otherwise pass as UTF-8. */
function decodeText(bytes: Buffer, source: string): string {
  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw encodingError(source);
  }
  return bytes.toString('utf8').replace(/^\uFEFF/, '');
}

function encodingError(source: string): ConfigurationError {
  return new ConfigurationError(
    `The message from ${source} is not valid UTF-8 text, so nothing was sent. ` +
    'Only UTF-8 (with or without a BOM) is supported; re-save the text as UTF-8.'
  );
}

function notRegularFileError(path: string): ConfigurationError {
  return new ConfigurationError(
    `Message file is not a regular file: ${path}. For piped text or process substitution, pipe the text in and use - instead.`
  );
}

function capError(maxBytes: number): ConfigurationError {
  return new ConfigurationError(
    `Message is larger than the ${maxBytes}-byte limit. Shorten it, or split it across messages.`
  );
}

function toFileError(error: unknown, path: string): ConfigurationError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') {
    return new ConfigurationError(`Message file not found: ${path}`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new ConfigurationError(`Cannot read message file (permission denied): ${path}`);
  }
  if (code === 'EISDIR') {
    return notRegularFileError(path);
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new ConfigurationError(`Cannot read message file ${path}: ${reason}`);
}
