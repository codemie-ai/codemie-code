import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import {
  COMMAND_MARKER_TTL_MS,
  consumeCommandExpansion,
  recordCommandExpansion,
} from '../command-marker.js';

let codemieHome: string;

function markerDir(): string {
  return join(codemieHome, 'analytics', 'state', 'command-markers');
}

function backdate(file: string, ageMs: number): void {
  const when = new Date(Date.now() - ageMs);
  utimesSync(join(markerDir(), file), when, when);
}

beforeEach(() => {
  codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
  process.env.CODEMIE_HOME = codemieHome;
});

afterEach(async () => {
  delete process.env.CODEMIE_HOME;
  await logger.close();
  try { rmSync(codemieHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
});

describe('command marker', () => {
  it('finds no marker before one is recorded', async () => {
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(false);
  });

  it('is consumed exactly once after it is recorded', async () => {
    await recordCommandExpansion('s1', 'p1');
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(true);
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(false);
  });

  it('does not match another prompt or session', async () => {
    await recordCommandExpansion('s1', 'p1');
    expect(await consumeCommandExpansion('s1', 'p2')).toBe(false);
    expect(await consumeCommandExpansion('s2', 'p1')).toBe(false);
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(true);
  });

  it('stores nothing in the marker file', async () => {
    await recordCommandExpansion('s1', 'p1');
    expect(readdirSync(markerDir())).toEqual(['s1.p1']);
    const { statSync } = await import('node:fs');
    expect(statSync(join(markerDir(), 's1.p1')).size).toBe(0);
  });

  it('records and finds nothing for an undefined prompt id', async () => {
    await recordCommandExpansion('s1', undefined);
    expect(existsSync(markerDir())).toBe(false);
    expect(await consumeCommandExpansion('s1', undefined)).toBe(false);
  });

  it.each(['../evil', 'a/b', '', 'a.b', 'x'.repeat(129)])('rejects the unsafe id %j', async (bad) => {
    await recordCommandExpansion('s1', bad);
    await recordCommandExpansion(bad, 'p1');
    expect(existsSync(markerDir())).toBe(false);
    expect(await consumeCommandExpansion('s1', bad)).toBe(false);
    expect(await consumeCommandExpansion(bad, 'p1')).toBe(false);
  });

  it('treats a marker older than the TTL as absent and deletes it', async () => {
    await recordCommandExpansion('s1', 'p1');
    backdate('s1.p1', COMMAND_MARKER_TTL_MS + 60_000);
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(false);
    expect(existsSync(join(markerDir(), 's1.p1'))).toBe(false);
  });

  it('sweeps expired markers of other prompts when recording', async () => {
    await recordCommandExpansion('s1', 'old');
    backdate('s1.old', COMMAND_MARKER_TTL_MS + 60_000);
    await recordCommandExpansion('s1', 'fresh');
    expect(readdirSync(markerDir())).toEqual(['s1.fresh']);
  });

  it('fails closed when the marker location cannot be read', async () => {
    // A file where the directory should be makes every operation fail.
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(codemieHome, 'analytics'), { recursive: true });
    writeFileSync(join(codemieHome, 'analytics', 'state'), 'not a directory');
    await expect(recordCommandExpansion('s1', 'p1')).resolves.toBeUndefined();
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(false);
  });

  it('still reports a command when the marker cannot be removed (CR-003)', async () => {
    // A directory at the marker path makes stat succeed and unlink fail.
    mkdirSync(join(markerDir(), 's1.p1'), { recursive: true });
    expect(await consumeCommandExpansion('s1', 'p1')).toBe(true);
  });

  it('logs at debug level when an id disables the marker (CR-002)', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    try {
      await recordCommandExpansion('s1', undefined);
      await recordCommandExpansion('s1', '../evil');
      const lines = debug.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes('no prompt_id'))).toBe(true);
      expect(lines.some((line) => line.includes('unexpected shape'))).toBe(true);
      expect(JSON.stringify(debug.mock.calls)).not.toContain('evil');
    } finally {
      debug.mockRestore();
    }
  });

  describe('hook order contract (EPMCDME-19111)', () => {
    it('finds the marker when the expansion hook ran first, as observed under claude -p', async () => {
      await recordCommandExpansion('s1', 'p1');
      expect(await consumeCommandExpansion('s1', 'p1', { graceMs: 250 })).toBe(true);
    });

    it('finds a marker that lands within the grace period when the submit hook ran first', async () => {
      const late = setTimeout(() => { void recordCommandExpansion('s1', 'p1'); }, 80);
      try {
        expect(await consumeCommandExpansion('s1', 'p1', { graceMs: 600 })).toBe(true);
      } finally {
        clearTimeout(late);
      }
    });

    it('fails closed once the grace period has passed with no marker', async () => {
      const started = Date.now();
      expect(await consumeCommandExpansion('s1', 'p1', { graceMs: 120 })).toBe(false);
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    });

    it('does not wait when no grace period is given or the prompt id is unusable', async () => {
      const started = Date.now();
      expect(await consumeCommandExpansion('s1', 'p1')).toBe(false);
      expect(await consumeCommandExpansion('s1', undefined, { graceMs: 5_000 })).toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
    });
  });
});
