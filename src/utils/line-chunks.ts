/**
 * A file's byte range read by lines, one bounded read at a time.
 */
import { open } from 'node:fs/promises';

/** The input bytes of one read of {@link forEachChunk}: what a caller converts, appends or compresses before the reader yields. */
export const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Calls `onLines` with the lines of `[start, end)` of `path` (strings, no newline in them) and yields to the event loop
 * after each call. A call holds the whole lines of one read of at most `CHUNK_BYTES`; a longer line is carried until
 * its newline and handed over with the whole lines of the read that ends it. `unfinished` is `true` for the one last
 * call that holds the bytes after the last newline of the range, `false` for every other call.
 */
export async function forEachChunk(
  path: string,
  start: number,
  end: number,
  onLines: (lines: string[], unfinished: boolean) => Promise<void>
): Promise<void> {
  if (end <= start) return;
  const handle = await open(path, 'r');
  try {
    let position = start;
    // The bytes after the last newline read so far, as the reads gave them: joined once, when their newline comes.
    let carry: Buffer[] = [];
    let carried = 0;
    while (position < end) {
      const length = Math.min(end - position, carried < CHUNK_BYTES ? CHUNK_BYTES - carried : CHUNK_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const read = buffer.subarray(0, bytesRead);
      const lastNewline = read.lastIndexOf(NEWLINE);
      if (lastNewline < 0) {
        carry.push(read);
        carried += read.length;
        continue;
      }
      const lines = Buffer.concat([...carry, read.subarray(0, lastNewline)]);
      carry = lastNewline + 1 < read.length ? [read.subarray(lastNewline + 1)] : [];
      carried = read.length - lastNewline - 1;
      await onLines(lines.toString('utf-8').split('\n'), false);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (carried > 0) await onLines([Buffer.concat(carry).toString('utf-8')], true);
  } finally {
    await handle.close();
  }
}
