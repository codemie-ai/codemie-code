import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';

vi.mock('../../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('../installer.js', () => ({
  runInstall: vi.fn()
}));

vi.mock('../update-state.js', () => ({
  recordFailure: vi.fn(async () => undefined),
  recordAttemptStart: vi.fn(async () => undefined),
  readUpdateState: vi.fn(async () => null)
}));

vi.mock('../update-check-time.js', () => ({
  recordUpdateCheck: vi.fn(async () => undefined)
}));

vi.mock('../update-lock.js', () => ({
  readLockHolder: vi.fn(async () => null),
  isLockLive: vi.fn(() => true)
}));

import { runInstall } from '../installer.js';
import { recordFailure, recordAttemptStart, readUpdateState } from '../update-state.js';
import { recordUpdateCheck } from '../update-check-time.js';
import { readLockHolder } from '../update-lock.js';
import { runInstallerMain } from '../installer-main.js';

const KEY = Symbol.for('codemie.install-identity');

describe('runInstallerMain (the detached installer process)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readUpdateState).mockResolvedValue(null);
    vi.mocked(readLockHolder).mockResolvedValue(null);
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  it('installs the target in the background and saves the check time on success', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '2.0.0' });

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(0);

    expect(runInstall).toHaveBeenCalledWith('2.0.0', { foreground: false });
    expect(recordUpdateCheck).toHaveBeenCalledTimes(1);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('refuses an invalid target without installing', async () => {
    await expect(runInstallerMain(['../evil'])).resolves.toBe(1);
    await expect(runInstallerMain([])).resolves.toBe(1);

    expect(runInstall).not.toHaveBeenCalled();
  });

  it('leaves the failure record to the installer', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'npm exited with 1' });
    vi.mocked(readUpdateState).mockResolvedValue({ target: '2.0.0', attempts: 1, startedAt: Date.now() + 1000 });

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(1);

    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordUpdateCheck).not.toHaveBeenCalled();
  });

  it('exits 0 and records nothing when another install runs', async () => {
    vi.mocked(readLockHolder).mockResolvedValue({ pid: 1, token: 't', heartbeatAt: Date.now() });
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'busy', skipped: 'lock-held' });

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(0);

    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordUpdateCheck).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', { ok: false as const, reason: 'EACCES' }],
    ['finds a lock that nobody holds and that cannot be created', { ok: false as const, reason: 'busy', skipped: 'lock-held' as const }],
  ])('saves the check time when the install %s without a counted attempt, so commands do not respawn it', async (_name, result) => {
    // An older attempt of the same target does not count for this run
    vi.mocked(readUpdateState).mockResolvedValue({ target: '2.0.0', attempts: 1, startedAt: 1 });
    vi.mocked(runInstall).mockResolvedValue(result);

    await runInstallerMain(['2.0.0']);

    expect(recordUpdateCheck).toHaveBeenCalledTimes(1);
  });

  it('saves the check time when an unexpected throw cannot be recorded either', async () => {
    vi.mocked(runInstall).mockRejectedValue(new Error('boom'));
    vi.mocked(recordAttemptStart).mockRejectedValueOnce(new Error('EACCES'));

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(1);

    expect(recordUpdateCheck).toHaveBeenCalledTimes(1);
  });

  it('saves the check time when a hand install won, so the next command does not start over', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'changed', skipped: 'global-changed' });

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(0);

    expect(recordUpdateCheck).toHaveBeenCalledTimes(1);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('records an unexpected throw as the failure reason', async () => {
    vi.mocked(runInstall).mockRejectedValue(new Error('boom'));

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(1);

    expect(recordFailure).toHaveBeenCalledWith('Error: boom');
  });

  it('counts an attempt for a throw before the installer recorded one, so retries stay bounded', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(null);
    vi.mocked(runInstall).mockRejectedValue(new Error('boom'));

    await expect(runInstallerMain(['2.0.0'])).resolves.toBe(1);

    expect(recordAttemptStart).toHaveBeenCalledWith('2.0.0');
    expect(vi.mocked(recordAttemptStart).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(recordFailure).mock.invocationCallOrder[0]
    );
  });

  it('does not count the attempt twice when the installer already recorded it', async () => {
    vi.mocked(readUpdateState).mockResolvedValue({ target: '2.0.0', attempts: 1, startedAt: Date.now() + 1000 });
    vi.mocked(runInstall).mockRejectedValue(new Error('boom'));

    await runInstallerMain(['2.0.0']);

    expect(recordAttemptStart).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledWith('Error: boom');
  });

  it('runs against the global package the starting command named', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '2.0.0' });
    const globalRoot = process.cwd();

    await runInstallerMain(['2.0.0', globalRoot]);

    const identity = (globalThis as Record<symbol, { globalRoot: string; stableEntry: string } | undefined>)[KEY];
    expect(identity?.globalRoot).toBe(globalRoot);
    expect(identity?.stableEntry).toBe(path.join(globalRoot, 'bin', 'codemie.js'));
  });

  it('ignores a global root that is not an absolute path', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '2.0.0' });

    await runInstallerMain(['2.0.0', 'relative/dir']);

    expect((globalThis as Record<symbol, unknown>)[KEY]).toBeUndefined();
  });
});
