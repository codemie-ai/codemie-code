import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLastDrop, recordDrop } from '../drop-ledger.js';

const WEEK_MS = 7 * 24 * 60 * 60_000;

describe('last drop time', () => {
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'last-drop-'));
    process.env.CODEMIE_HOME = home;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it('is undefined before any drop', async () => {
    expect(await readLastDrop()).toBeUndefined();
  });

  it('keeps only the latest recorded time', async () => {
    const now = Date.now();
    await recordDrop(now - 2000);
    await recordDrop(now - 1000);
    expect(await readLastDrop(now)).toBe(now - 1000);
  });

  it('forgets a drop older than the retention', async () => {
    const now = Date.now();
    await recordDrop(now - WEEK_MS - 1);
    expect(await readLastDrop(now)).toBeUndefined();
  });

  it('ignores a torn or foreign file', async () => {
    await recordDrop(1);
    const file = join(home, 'analytics', 'state', 'last-drop.json');
    writeFileSync(file, '{not json');
    expect(await readLastDrop(2)).toBeUndefined();
    writeFileSync(file, '{"at":"yesterday"}');
    expect(await readLastDrop(2)).toBeUndefined();
  });

  it('never throws when the directory cannot be written', async () => {
    writeFileSync(join(home, 'a-file'), 'x');
    process.env.CODEMIE_HOME = join(home, 'a-file');
    await expect(recordDrop(1)).resolves.toBeUndefined();
  });
});
