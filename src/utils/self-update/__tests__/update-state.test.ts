import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('update state', () => {
  let home: string;
  let previousHome: string | undefined;
  let statePath: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-update-state-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    statePath = path.join(home, 'versions', 'update-state.json');
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  async function load(): Promise<typeof import('../update-state.js')> {
    return import('../update-state.js');
  }

  describe('readUpdateState', () => {
    it('returns null when the file is missing', async () => {
      const { readUpdateState } = await load();
      expect(await readUpdateState()).toBeNull();
    });

    it('returns null for malformed JSON', async () => {
      const { readUpdateState } = await load();
      await mkdir(path.dirname(statePath), { recursive: true });
      await writeFile(statePath, '{not json', 'utf-8');
      expect(await readUpdateState()).toBeNull();
    });

    it('returns null for a file of the wrong shape', async () => {
      const { readUpdateState } = await load();
      await mkdir(path.dirname(statePath), { recursive: true });
      await writeFile(statePath, JSON.stringify({ target: 5, attempts: 'x' }), 'utf-8');
      expect(await readUpdateState()).toBeNull();
    });
  });

  describe('recordAttemptStart', () => {
    it('counts the attempt before any result is known', async () => {
      const { recordAttemptStart, readUpdateState } = await load();
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);

      await recordAttemptStart('1.2.3');

      const state = await readUpdateState();
      expect(state).toMatchObject({ target: '1.2.3', attempts: 1, startedAt: 1_000_000 });
      const onDisk = JSON.parse(await readFile(statePath, 'utf-8'));
      expect(onDisk.attempts).toBe(1);
    });

    it('increments the count for the same target', async () => {
      const { recordAttemptStart, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await recordAttemptStart('1.2.3');
      expect((await readUpdateState())?.attempts).toBe(2);
    });

    it('starts a fresh count and clears the reason when the target changes, keeping the notice mark', async () => {
      const { recordAttemptStart, recordFailure, markNoticeShown, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await recordAttemptStart('1.2.3');
      await recordFailure('boom');
      await markNoticeShown('1.2.3');

      await recordAttemptStart('1.3.0');

      const state = await readUpdateState();
      expect(state?.target).toBe('1.3.0');
      expect(state?.attempts).toBe(1);
      expect(state?.lastReason).toBeUndefined();
      expect(state?.noticeShownFor).toBe('1.2.3');
    });

    it('keeps the reason when the target is the same', async () => {
      const { recordAttemptStart, recordFailure, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await recordFailure('boom');
      await recordAttemptStart('1.2.3');
      expect((await readUpdateState())?.lastReason).toBe('boom');
    });
  });

  it('still reports an interrupted attempt while its retry is running', async () => {
    const { recordAttemptStart, failureReason, readUpdateState } = await load();
    await recordAttemptStart('1.2.3');
    // Killed here, before it recorded a reason; the retry then holds the lock
    await recordAttemptStart('1.2.3');

    const reason = failureReason(await readUpdateState(), true);

    expect(reason).toContain('interrupted');
    expect(reason).toContain('attempt 1');
  });

  describe('recordFailure', () => {
    it('keeps target and attempts and sets the reason', async () => {
      const { recordAttemptStart, recordFailure, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await recordFailure('network down');
      expect(await readUpdateState()).toMatchObject({ target: '1.2.3', attempts: 1, lastReason: 'network down' });
    });

    it('does nothing when there is no state', async () => {
      const { recordFailure, readUpdateState } = await load();
      await recordFailure('x');
      expect(await readUpdateState()).toBeNull();
    });
  });

  describe('clearUpdateState', () => {
    it('removes the state and tolerates a missing file', async () => {
      const { recordAttemptStart, clearUpdateState, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await clearUpdateState();
      expect(await readUpdateState()).toBeNull();
      await expect(clearUpdateState()).resolves.toBeUndefined();
    });
  });

  describe('pendingTarget', () => {
    it('returns null without state', async () => {
      const { pendingTarget } = await load();
      expect(pendingTarget(null, false)).toBeNull();
    });

    it('returns the target while attempts are below 4', async () => {
      const { pendingTarget } = await load();
      for (const attempts of [1, 2, 3]) {
        expect(pendingTarget({ target: '1.2.3', attempts, startedAt: 1 }, false)).toBe('1.2.3');
      }
    });

    it('returns null after the first try and 3 retries have failed', async () => {
      const { pendingTarget, recordAttemptStart, readUpdateState } = await load();
      for (let i = 0; i < 4; i++) await recordAttemptStart('1.2.3');
      expect(pendingTarget(await readUpdateState(), false)).toBeNull();
    });

    it('returns null while the lock is held', async () => {
      const { pendingTarget } = await load();
      expect(pendingTarget({ target: '1.2.3', attempts: 1, startedAt: 1 }, true)).toBeNull();
    });
  });

  describe('shouldShowNotice', () => {
    it('is false without state, or for an attempt without a reason that is still running', async () => {
      const { shouldShowNotice } = await load();
      expect(shouldShowNotice(null, false)).toBe(false);
      expect(shouldShowNotice({ target: '1.2.3', attempts: 1, startedAt: 1 }, true)).toBe(false);
    });

    it('is true for an interrupted attempt: no reason and no live install', async () => {
      const { shouldShowNotice } = await load();
      expect(shouldShowNotice({ target: '1.2.3', attempts: 1, startedAt: 1 }, false)).toBe(true);
      expect(shouldShowNotice({ target: '1.2.3', attempts: 1, startedAt: 1, noticeShownFor: '1.2.3' }, false)).toBe(false);
    });

    it('is true once per target', async () => {
      const { recordAttemptStart, recordFailure, shouldShowNotice, markNoticeShown, readUpdateState } = await load();
      await recordAttemptStart('1.2.3');
      await recordFailure('boom');
      expect(shouldShowNotice(await readUpdateState(), false)).toBe(true);

      await markNoticeShown('1.2.3');
      expect(shouldShowNotice(await readUpdateState(), false)).toBe(false);

      await recordAttemptStart('1.3.0');
      await recordFailure('boom again');
      expect(shouldShowNotice(await readUpdateState(), true)).toBe(true);
    });
  });

  describe('failureReason', () => {
    it('is the recorded reason, else an interrupted attempt when no install runs, else none', async () => {
      const { failureReason } = await load();
      expect(failureReason({ target: '1.2.3', attempts: 1, startedAt: 1, lastReason: 'boom' }, false)).toBe('boom');
      expect(failureReason({ target: '1.2.3', attempts: 3, startedAt: 1 }, false)).toContain('interrupted');
      expect(failureReason({ target: '1.2.3', attempts: 3, startedAt: 1 }, false)).toContain('attempt 3');
      expect(failureReason({ target: '1.2.3', attempts: 1, startedAt: 1 }, true)).toBeUndefined();
      expect(failureReason(null, false)).toBeUndefined();
    });
  });

  describe('markNoticeShown', () => {
    it('does nothing when there is no state', async () => {
      const { markNoticeShown, readUpdateState } = await load();
      await markNoticeShown('1.2.3');
      expect(await readUpdateState()).toBeNull();
    });
  });
});
