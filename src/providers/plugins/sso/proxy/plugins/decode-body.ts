import { brotliDecompress, gunzip, inflate } from 'zlib';

/**
 * Decompresses a response or request body of a `content-encoding`, failing once the output passes `maxOutputLength`.
 * An empty or `identity` encoding returns the input; `x-gzip` is gzip; any other encoding rejects.
 */
export function decodeBody(encoding: string, body: Buffer, maxOutputLength: number): Promise<Buffer> {
  const name = encoding.trim().toLowerCase();
  if (name === '' || name === 'identity') return Promise.resolve(body);
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, result: Buffer): void => (error ? reject(error) : resolve(result));
    const options = { maxOutputLength };
    if (name === 'br') brotliDecompress(body, options, done);
    else if (name === 'deflate') inflate(body, options, done);
    else if (name === 'gzip' || name === 'x-gzip') gunzip(body, options, done);
    else reject(new Error(`unsupported content-encoding: ${name}`));
  });
}
