/**
 * Chunked upload of a local file through a pre-authorised upload session: mail draft attachments today, and the
 * `drive upload`. Chunks go in order with `Content-Range`; the core send never re-sends one after a
 * 5xx, and the upload URL never reaches a log or an error.
 */

import { open } from 'node:fs/promises';
import { invalidInput } from '../errors.js';
import type { GraphClient, GraphResponse } from './send.js';

/** Graph needs upload chunks in multiples of 320 KiB; ten of them is the largest such size not above 3.2 MiB. */
export const UPLOAD_CHUNK_BYTES = 10 * 320 * 1024;

export interface ChunkedUpload {
  client: GraphClient;
  /** The session's `uploadUrl`, used exactly as Graph returned it. */
  uploadUrl: string;
  path: string;
  /** The size the session was created for; exactly this many bytes are sent. */
  size: number;
  /** A multiple of 320 KiB (default {@link UPLOAD_CHUNK_BYTES}). */
  chunkBytes?: number;
  /** Called after each chunk Graph accepted, with the bytes sent so far (the whole size after the last one). */
  onChunkSent?: (sentBytes: number) => void;
}

/**
 * Send `size` bytes of `path` to the session and return the answer to the last chunk (the created item, for a drive
 * upload). A file that shrinks while it is read is an `invalid_input` error rather than a zero-padded chunk.
 */
export async function uploadFileInChunks(upload: ChunkedUpload): Promise<GraphResponse> {
  const chunkBytes = upload.chunkBytes ?? UPLOAD_CHUNK_BYTES;
  if (upload.size <= 0) throw invalidInput(`"${upload.path}" is empty; an upload session needs at least one byte.`);
  const handle = await open(upload.path, 'r');
  let last: GraphResponse | undefined;
  try {
    for (let offset = 0; offset < upload.size; offset += chunkBytes) {
      const length = Math.min(chunkBytes, upload.size - offset);
      const chunk = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(chunk, filled, length - filled, offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled !== length) throw invalidInput(`"${upload.path}" changed while it was being uploaded; the rest was not sent.`);
      last = await upload.client.send({
        method: 'PUT',
        uploadUrl: upload.uploadUrl,
        body: {
          kind: 'bytes',
          data: chunk,
          headers: { 'Content-Range': `bytes ${offset}-${offset + length - 1}/${upload.size}`, 'Content-Length': String(length) },
        },
      });
      upload.onChunkSent?.(offset + length);
    }
  } finally {
    await handle.close();
  }
  return last as GraphResponse;
}
