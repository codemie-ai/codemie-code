import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REDUCED_SESSION_TTL_MS, isReducedSession, markReducedSession, reducedSessionDir } from '../reduced-session.js';

let home: string;
let prev: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'reduced-session-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function setMtime(file: string, ms: number): void {
  utimesSync(file, ms / 1000, ms / 1000);
}

describe('reduced-session marker', () => {
  it('is absent until written, then found for that agent and session only', async () => {
    expect(await isReducedSession('copilot-cli-otlp', 's1')).toBe(false);
    await markReducedSession('copilot-cli-otlp', 's1');
    expect(await isReducedSession('copilot-cli-otlp', 's1')).toBe(true);
    expect(await isReducedSession('copilot-cli-otlp', 's2')).toBe(false);
    expect(await isReducedSession('claude-code-otlp', 's1')).toBe(false);
  });

  it('ignores an empty session id', async () => {
    await markReducedSession('copilot-cli-otlp', '');
    expect(await isReducedSession('copilot-cli-otlp', '')).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  it('stores no session id, only a hash and a timestamp, and leaves no temp file', async () => {
    await markReducedSession('copilot-cli-otlp', 'secret-session-id');
    const files = readdirSync(reducedSessionDir());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.json$/);
    const content = readFileSync(join(reducedSessionDir(), files[0]), 'utf8');
    expect(content).not.toContain('secret-session-id');
    expect(JSON.parse(content)).toEqual({ v: 1, at: expect.any(Number) });
  });

  it('expires after the TTL, and a reduced hook refreshes a day-old marker so an active session keeps it', async () => {
    const now = Date.now();
    await markReducedSession('copilot-cli-otlp', 's1', now);
    const [file] = readdirSync(reducedSessionDir());
    const marker = join(reducedSessionDir(), file);

    setMtime(marker, now - 2 * DAY_MS);
    await markReducedSession('copilot-cli-otlp', 's1', now);
    expect(now - statSync(marker).mtimeMs).toBeLessThan(DAY_MS);

    setMtime(marker, now - REDUCED_SESSION_TTL_MS - DAY_MS);
    expect(await isReducedSession('copilot-cli-otlp', 's1', now)).toBe(false);
  });

  it('prunes expired markers of other sessions when it writes one', async () => {
    const now = Date.now();
    await markReducedSession('copilot-cli-otlp', 'old', now);
    const [oldFile] = readdirSync(reducedSessionDir());
    setMtime(join(reducedSessionDir(), oldFile), now - REDUCED_SESSION_TTL_MS - DAY_MS);
    await markReducedSession('copilot-cli-otlp', 'new', now);
    expect(readdirSync(reducedSessionDir())).toHaveLength(1);
    expect(await isReducedSession('copilot-cli-otlp', 'new', now)).toBe(true);
  });
});
