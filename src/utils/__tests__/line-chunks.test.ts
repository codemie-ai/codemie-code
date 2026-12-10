/**
 * The lines `forEachChunk` hands over: a line longer than one read whole, the bytes after the last newline, a range.
 * @group unit
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forEachChunk } from '../line-chunks.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'line-chunks-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Every call of `onLines` over `[start, end)` of a file holding `text`. */
async function calls(text: string, start = 0, end = Buffer.byteLength(text)): Promise<Array<{ lines: string[]; unfinished: boolean }>> {
  const path = join(dir, 'file.jsonl');
  writeFileSync(path, text);
  const seen: Array<{ lines: string[]; unfinished: boolean }> = [];
  await forEachChunk(path, start, end, async (lines, unfinished) => {
    seen.push({ lines, unfinished });
  });
  return seen;
}

describe('forEachChunk', () => {
  it('hands over a short line, a line of 2.5 MiB whole, and a short line, none of them unfinished', async () => {
    const long = '0123456789abcdef'.repeat(163_840);

    const seen = await calls(`first\n${long}\nlast\n`);

    const lines = seen.flatMap((call) => call.lines);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('first');
    expect(lines[1]).toHaveLength(2_621_440);
    expect(lines[1] === long).toBe(true);
    expect(lines[2]).toBe('last');
    expect(seen.every((call) => !call.unfinished)).toBe(true);
  });

  it('hands over the bytes after the last newline in one last call marked unfinished', async () => {
    expect(await calls('a\nb\ntail')).toEqual([
      { lines: ['a', 'b'], unfinished: false },
      { lines: ['tail'], unfinished: true },
    ]);
  });

  it('hands over the lines of a range inside the file alone', async () => {
    expect(await calls('one\ntwo\nthree\n', 4, 8)).toEqual([{ lines: ['two'], unfinished: false }]);
  });

  it('a file that ends on a newline hands over no empty last line', async () => {
    expect(await calls('a\nb\n')).toEqual([{ lines: ['a', 'b'], unfinished: false }]);
  });
});
