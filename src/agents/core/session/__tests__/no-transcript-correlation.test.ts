import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

describe('waitForTranscript', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wait-transcript-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns true without sleeping when the file is present', async () => {
    const { waitForTranscript } = await import('../no-transcript-correlation.js');
    const path = join(dir, 'present.jsonl');
    writeFileSync(path, '{}\n');
    const sleep = vi.fn().mockResolvedValue(undefined);

    expect(await waitForTranscript(path, { sleep })).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('returns false after sleeping the whole budget when the file never appears', async () => {
    const { waitForTranscript } = await import('../no-transcript-correlation.js');
    const sleep = vi.fn().mockResolvedValue(undefined);

    expect(await waitForTranscript(join(dir, 'missing.jsonl'), { timeoutMs: 600, intervalMs: 200, sleep })).toBe(false);
    expect(sleep).toHaveBeenCalledTimes(3);
    const total = sleep.mock.calls.reduce((sum, [ms]) => sum + (ms as number), 0);
    expect(total).toBeLessThanOrEqual(600);
  });

  it('returns true when the file appears during the wait', async () => {
    const { waitForTranscript } = await import('../no-transcript-correlation.js');
    const path = join(dir, 'late.jsonl');
    let calls = 0;
    const sleep = vi.fn(async () => {
      calls += 1;
      if (calls === 2) writeFileSync(path, '{}\n');
    });

    expect(await waitForTranscript(path, { timeoutMs: 2000, intervalMs: 200, sleep })).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('treats an unreadable file as present and does not throw', async () => {
    const fs = await import('fs');
    const { waitForTranscript } = await import('../no-transcript-correlation.js');
    vi.mocked(fs.accessSync).mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    const sleep = vi.fn().mockResolvedValue(undefined);

    expect(await waitForTranscript(join(dir, 'locked.jsonl'), { sleep })).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
  });
});
