/**
 * Production-size checks for the message-input readers.
 * The developer tests in message-input.test.ts cover the cap logic with tiny limits;
 * these use the real MESSAGE_INPUT_MAX_BYTES and real 1 MiB payloads.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { MESSAGE_INPUT_MAX_BYTES } from '@/cli/commands/assistants/constants.js';
import { readMessageFile, readMessageStdin } from '@/utils/message-input.js';

const ONE_MIB = 1048576;
const BOM = '﻿';

/** Feed a buffer to a stream in 64 KiB chunks, then end it. */
function feed(stream: PassThrough, data: Buffer): void {
  const chunk = 64 * 1024;
  for (let i = 0; i < data.length; i += chunk) {
    stream.write(data.subarray(i, i + chunk));
  }
  stream.end();
}

function readStdin(stream: PassThrough): Promise<string> {
  return readMessageStdin({
    maxBytes: MESSAGE_INPUT_MAX_BYTES,
    idleTimeoutMs: 30_000,
    isTTY: false,
    stream,
  });
}

describe('message-input at the production limit', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'message-input-limits-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('production limit is exactly 1048576 bytes', () => {
    expect(MESSAGE_INPUT_MAX_BYTES).toBe(ONE_MIB);
  });

  describe('readMessageFile', () => {
    it('preserves a file of exactly 1 MiB (multi-byte content, exact)', async () => {
      const text = 'é'.repeat(ONE_MIB / 2); // 2 bytes each
      const path = join(dir, 'exact.md');
      await writeFile(path, text, 'utf8');

      const result = await readMessageFile(path, MESSAGE_INPUT_MAX_BYTES);

      expect(Buffer.byteLength(result, 'utf8')).toBe(ONE_MIB);
      expect(result === text).toBe(true);
    });

    it('rejects a file of 1 MiB + 1 byte and names the 1048576-byte limit', async () => {
      const path = join(dir, 'over.md');
      await writeFile(path, Buffer.alloc(ONE_MIB + 1, 'a'));

      await expect(readMessageFile(path, MESSAGE_INPUT_MAX_BYTES)).rejects.toThrow(/1048576/);
    });
  });

  describe('readMessageStdin', () => {
    it('preserves stdin of exactly 1 MiB (multi-byte content, exact)', async () => {
      const text = 'é'.repeat(ONE_MIB / 2);
      const stream = new PassThrough();

      const pending = readStdin(stream);
      feed(stream, Buffer.from(text, 'utf8'));
      const result = await pending;

      expect(Buffer.byteLength(result, 'utf8')).toBe(ONE_MIB);
      expect(result === text).toBe(true);
    });

    it('rejects stdin of 1 MiB + 1 byte and names the 1048576-byte limit', async () => {
      const stream = new PassThrough();

      const pending = readStdin(stream);
      const assertion = expect(pending).rejects.toThrow(/1048576/);
      feed(stream, Buffer.alloc(ONE_MIB + 1, 'a'));

      await assertion;
    });

    it('strips a leading UTF-8 BOM and keeps the rest exact', async () => {
      const stream = new PassThrough();

      const pending = readStdin(stream);
      stream.write(Buffer.from(`${BOM}  héllo\n`, 'utf8'));
      stream.end();

      await expect(pending).resolves.toBe('  héllo\n');
    });

    it('strips a BOM that arrives split across chunks', async () => {
      const bytes = Buffer.from(`${BOM}hi`, 'utf8'); // EF BB BF 68 69
      const stream = new PassThrough();

      const pending = readStdin(stream);
      stream.write(bytes.subarray(0, 1));
      stream.write(bytes.subarray(1, 4));
      stream.write(bytes.subarray(4));
      stream.end();

      await expect(pending).resolves.toBe('hi');
    });

    it('strips only one leading BOM, not a later one', async () => {
      const stream = new PassThrough();

      const pending = readStdin(stream);
      stream.write(Buffer.from(`${BOM}a${BOM}b`, 'utf8'));
      stream.end();

      await expect(pending).resolves.toBe(`a${BOM}b`);
    });
  });
});
