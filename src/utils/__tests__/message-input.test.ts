/**
 * Unit tests for the message-input reader (--message-file and stdin for `assistants chat`).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { once } from 'events';
import { CodeMieError } from '@/utils/errors.js';

async function load(): Promise<typeof import('../message-input.js')> {
  return import('../message-input.js');
}

describe('message-input', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'message-input-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  describe('readMessageFile', () => {
    it('reads UTF-8 text from a file', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'msg.md');
      const text = 'héllo 世界\nsecond line\n';
      await writeFile(path, text, 'utf8');

      await expect(readMessageFile(path, 1024)).resolves.toBe(text);
    });

    it('rejects a missing path with a not-found error', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'missing.md');

      await expect(readMessageFile(path, 1024)).rejects.toThrow(/not found/);
      await expect(readMessageFile(path, 1024)).rejects.toThrow(path);
    });

    it('rejects a directory as not a regular file', async () => {
      const { readMessageFile } = await load();
      const sub = join(dir, 'a-directory');
      await mkdir(sub);

      await expect(readMessageFile(sub, 1024)).rejects.toThrow(/not a regular file/);
    });

    it('names the stdin marker in the not-a-regular-file error', async () => {
      const { readMessageFile } = await load();
      const sub = join(dir, 'another-directory');
      await mkdir(sub);

      await expect(readMessageFile(sub, 1024)).rejects.toThrow(/use - instead/);
    });

    it('strips a leading UTF-8 byte-order mark from the text', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'bom.md');
      await writeFile(path, '﻿hello', 'utf8');

      await expect(readMessageFile(path, 1024)).resolves.toBe('hello');
    });

    it('resolves an empty file to an empty string', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'empty.md');
      await writeFile(path, '', 'utf8');

      await expect(readMessageFile(path, 1024)).resolves.toBe('');
    });

    it('returns whitespace-only text unchanged; the caller decides', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'blank.md');
      await writeFile(path, '  \n\t ', 'utf8');

      await expect(readMessageFile(path, 1024)).resolves.toBe('  \n\t ');
    });

    it('resolves a file of exactly maxBytes bytes', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'exact.md');
      await writeFile(path, Buffer.alloc(16, 'a'));

      await expect(readMessageFile(path, 16)).resolves.toHaveLength(16);
    });

    it('rejects a file of maxBytes + 1 bytes and names the cap', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'over.md');
      await writeFile(path, Buffer.alloc(17, 'a'));

      await expect(readMessageFile(path, 16)).rejects.toThrow(/16/);
    });

    it('reads multibyte text of every UTF-8 width, including 4-byte characters', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'widths.md');
      const text = 'é € 世界 😀';
      await writeFile(path, text, 'utf8');

      await expect(readMessageFile(path, 1024)).resolves.toBe(text);
    });

    it('reads a BOM-prefixed file with multibyte text and strips only the BOM', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'bom-multibyte.md');
      await writeFile(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('世界 😀', 'utf8')]));

      await expect(readMessageFile(path, 1024)).resolves.toBe('世界 😀');
    });

    it.each([
      ['Latin-1 text', Buffer.from([0x68, 0xe9, 0x6c, 0x6c, 0x6f])],
      ['a lone continuation byte', Buffer.from([0x68, 0x80, 0x69])],
      ['a truncated multibyte sequence', Buffer.from([0x68, 0xe2, 0x82])],
      ['an overlong encoding', Buffer.from([0xc0, 0xaf])],
      ['a UTF-16 surrogate encoded in UTF-8', Buffer.from([0xed, 0xa0, 0x80])],
      ['UTF-16LE text with a BOM', Buffer.from('﻿hello', 'utf16le')],
      ['UTF-16BE text with a BOM', Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69])],
      ['ASCII-only UTF-16LE text without a BOM', Buffer.from('hello', 'utf16le')],
      ['text containing a NUL byte', Buffer.from('he\u0000llo', 'utf8')],
    ])('rejects %s with an encoding error that names the file', async (_label, bytes) => {
      const { readMessageFile } = await load();
      const path = join(dir, 'bad-encoding.md');
      await writeFile(path, bytes);

      const pending = readMessageFile(path, 1024);

      await expect(pending).rejects.toBeInstanceOf(CodeMieError);
      await expect(pending).rejects.toThrow(/not valid UTF-8/);
      await expect(pending).rejects.toThrow(path);
    });

    it('counts bytes, not characters, against the cap', async () => {
      const { readMessageFile } = await load();
      const path = join(dir, 'multibyte.md');
      // 6 characters, 18 bytes: under a 10-character cap, over a 10-byte cap
      await writeFile(path, '€'.repeat(6), 'utf8');

      await expect(readMessageFile(path, 10)).rejects.toThrow(/10/);
    });
  });

  describe('readMessageStdin', () => {
    it('resolves the text of several chunks joined in order', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write('hel');
      stream.write('lo ');
      stream.write('wörld');
      stream.end();

      await expect(pending).resolves.toBe('hello wörld');
    });

    it('rejects at once on a TTY with a pipe or --message-file hint, without touching the stream', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();
      const onSpy = vi.spyOn(stream, 'on');

      await expect(
        readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: true, stream })
      ).rejects.toThrow(/--message-file/);
      expect(onSpy).not.toHaveBeenCalled();
    });

    it('resolves an empty string when the stream ends with no data', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.end();

      await expect(pending).resolves.toBe('');
    });

    it('rejects as soon as the total passes the cap, stops reading and removes its listeners', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 16, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(Buffer.alloc(17, 'a'));

      await expect(pending).rejects.toThrow(/16/);
      expect(stream.listenerCount('data')).toBe(0);
      expect(stream.isPaused()).toBe(true);
    });

    it('rejects an open pipe with no data after the idle timeout, with a --message-file hint', async () => {
      vi.useFakeTimers();
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      const assertion = expect(pending).rejects.toThrow(/--message-file/);
      await vi.advanceTimersByTimeAsync(30_000);

      await assertion;
    });

    it('resets the idle timer on every chunk', async () => {
      vi.useFakeTimers();
      const { readMessageStdin } = await load();
      const stream = new PassThrough();
      const settled = vi.fn();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      pending.then(settled, settled);

      await vi.advanceTimersByTimeAsync(20_000);
      stream.write('a');
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).not.toHaveBeenCalled();

      const assertion = expect(pending).rejects.toThrow(/--message-file/);
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    });

    it('decodes a 3-byte UTF-8 character split across two chunks intact', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();
      const euro = Buffer.from('€', 'utf8');

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(euro.subarray(0, 1));
      stream.write(Buffer.concat([euro.subarray(1), Buffer.from('!', 'utf8')]));
      stream.end();

      await expect(pending).resolves.toBe('€!');
    });

    it('resolves BOM-prefixed multibyte text with the BOM stripped', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('世界 😀', 'utf8')]));
      stream.end();

      await expect(pending).resolves.toBe('世界 😀');
    });

    it('decodes a 4-byte character split across three chunks intact', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();
      const emoji = Buffer.from('😀', 'utf8');

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(emoji.subarray(0, 1));
      stream.write(emoji.subarray(1, 3));
      stream.write(emoji.subarray(3));
      stream.end();

      await expect(pending).resolves.toBe('😀');
    });

    it.each([
      ['Latin-1 text', Buffer.from([0x68, 0xe9, 0x6c, 0x6c, 0x6f])],
      ['UTF-16LE text with a BOM', Buffer.from('﻿hello', 'utf16le')],
      ['ASCII-only UTF-16LE text without a BOM', Buffer.from('hello', 'utf16le')],
      ['text containing a NUL byte', Buffer.from('he\u0000llo', 'utf8')],
    ])('rejects %s with an encoding error that names stdin', async (_label, bytes) => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(bytes);
      stream.end();

      await expect(pending).rejects.toBeInstanceOf(CodeMieError);
      await expect(pending).rejects.toThrow(/message from stdin is not valid UTF-8/);
    });

    it('rejects a multibyte character cut off by the end of the stream', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write(Buffer.from('€', 'utf8').subarray(0, 2));
      stream.end();

      await expect(pending).rejects.toThrow(/not valid UTF-8/);
    });

    it('rejects when the stream closes before it ends', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.write('partial');
      stream.destroy();

      await expect(pending).rejects.toThrow(/closed before/);
    });

    it('rejects at once when stdin was already closed', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();
      stream.end();
      stream.resume();
      await once(stream, 'end');

      await expect(
        readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream })
      ).rejects.toThrow(/already closed/);
    });

    it('rejects with a CodeMieError on a stream error', async () => {
      const { readMessageStdin } = await load();
      const stream = new PassThrough();

      const pending = readMessageStdin({ maxBytes: 1024, idleTimeoutMs: 30_000, isTTY: false, stream });
      stream.destroy(new Error('pipe broke'));

      await expect(pending).rejects.toBeInstanceOf(CodeMieError);
    });
  });
});
