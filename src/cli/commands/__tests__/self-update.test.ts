import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const CONNECT_MESSAGE =
  'This CodeMie CLI is part of CodeMie Connect. Update it from the CodeMie Connect app.';
const SEPARATE_INSTALL_NOTE = 'The global npm package is a separate install';

vi.mock('../../../utils/cli-updater.js', () => ({
  isCodemieConnectInstall: vi.fn().mockResolvedValue(true),
  checkForCliUpdate: vi.fn(),
  reportUpdateResult: vi.fn(async () => undefined),
  isAutoUpdateEnabled: vi.fn(),
  // Hoisted above the CONNECT_MESSAGE const: the factory must carry its own copy.
  CODEMIE_CONNECT_UPDATE_MESSAGE:
    'This CodeMie CLI is part of CodeMie Connect. Update it from the CodeMie Connect app.'
}));

vi.mock('../../../utils/self-update/installer.js', () => ({
  runInstall: vi.fn()
}));

vi.mock('../../../utils/self-update/update-lock.js', () => ({
  waitForLockRelease: vi.fn(async () => undefined)
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn(),
    fail: vi.fn()
  }))
}));

import ora from 'ora';
import { checkForCliUpdate, isCodemieConnectInstall, isAutoUpdateEnabled, reportUpdateResult } from '../../../utils/cli-updater.js';
import { runInstall } from '../../../utils/self-update/installer.js';
import { waitForLockRelease } from '../../../utils/self-update/update-lock.js';
import { createSelfUpdateCommand } from '../self-update.js';

describe('self-update command in CodeMie Connect', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['without --check', ['node', 'self-update']],
    ['with --check', ['node', 'self-update', '--check']]
  ])('prints the Connect message and does nothing else %s', async (_label, argv) => {
    await createSelfUpdateCommand().parseAsync(argv);

    expect(logSpy).toHaveBeenCalledWith(CONNECT_MESSAGE);
    // The npm package is a separate install; the message must not send Connect users to it.
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(SEPARATE_INSTALL_NOTE));
    expect(checkForCliUpdate).not.toHaveBeenCalled();
    expect(runInstall).not.toHaveBeenCalled();
    expect(ora).not.toHaveBeenCalled();
    const nonZeroExit = exitSpy.mock.calls.some(([code]) => code !== undefined && code !== 0);
    expect(nonZeroExit).toBe(false);
  });
});

describe('self-update command foreground install', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const printed = (spy: ReturnType<typeof vi.spyOn>): string =>
    spy.mock.calls.map((call: unknown[]) => String(call[0] ?? '')).join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isCodemieConnectInstall).mockResolvedValue(false);
    vi.mocked(isAutoUpdateEnabled).mockReturnValue(true);
    vi.mocked(checkForCliUpdate).mockResolvedValue({
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      hasUpdate: true
    } as never);
    vi.mocked(waitForLockRelease).mockResolvedValue(undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const run = (): Promise<unknown> => createSelfUpdateCommand().parseAsync(['node', 'self-update']);

  it('prints that an install is in progress, waits for it, then reports its own result', async () => {
    const order: string[] = [];
    vi.mocked(waitForLockRelease).mockImplementation(async (onWait) => {
      onWait();
      order.push('wait');
    });
    vi.mocked(runInstall).mockImplementation((async () => {
      order.push('install');
      return { ok: true, version: '1.1.0' };
    }) as never);

    await run();

    expect(printed(logSpy)).toContain('An update is already installing…');
    expect(order).toEqual(['wait', 'install']);
    expect(runInstall).toHaveBeenCalledWith('1.1.0', expect.objectContaining({ foreground: true }));
    expect(reportUpdateResult).toHaveBeenCalledWith('1.1.0', false);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('forwards the installer progress lines', async () => {
    vi.mocked(runInstall).mockImplementation((async (_target: string, opts: { onProgress?: (l: string) => void }) => {
      opts.onProgress?.('Downloading 1.1.0…');
      opts.onProgress?.('Verifying…');
      return { ok: true, version: '1.1.0' };
    }) as never);

    await run();

    const out = printed(logSpy);
    expect(out).toContain('Downloading 1.1.0…');
    expect(out).toContain('Verifying…');
  });

  it('explains a package the user cannot write and exits non-zero', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'not writable', skipped: 'not-writable' });

    await run();

    expect(printed(errSpy)).toContain('npm install -g @codemieai/code');
    expect(printed(errSpy)).not.toContain('sudo');
    expect(reportUpdateResult).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('tells an elevated user the true reason: no write-access claim and no sudo', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'elevated', skipped: 'elevated' });

    await run();

    const err = printed(errSpy);
    expect(err).toContain('without elevation');
    expect(err).toContain('npm install -g @codemieai/code');
    expect(err).not.toMatch(/sudo|not writable/);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('explains a checkout or project copy without advising a global install', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'not global', skipped: 'not-global' });

    await run();

    const err = printed(errSpy);
    expect(err).toContain('not a global npm install');
    expect(err).not.toContain('npm install -g');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  const LOCK_HELD = { ok: false, reason: 'lock held', skipped: 'lock-held' } as const;

  it('waits again and reports its own result when another install retakes the lock after the wait', async () => {
    vi.mocked(waitForLockRelease).mockImplementation(async (onWait) => { onWait(); });
    vi.mocked(runInstall).mockResolvedValueOnce(LOCK_HELD).mockResolvedValueOnce({ ok: true, version: '1.1.0' });

    await run();

    expect(waitForLockRelease).toHaveBeenCalledTimes(2);
    expect(runInstall).toHaveBeenCalledTimes(2);
    expect(printed(logSpy).split('An update is already installing…')).toHaveLength(2);
    expect(reportUpdateResult).toHaveBeenCalledWith('1.1.0', false);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('retries once, then gives up, when the lock cannot be taken and nobody holds it', async () => {
    vi.mocked(runInstall).mockResolvedValue(LOCK_HELD);

    await run();

    expect(runInstall).toHaveBeenCalledTimes(2);
    expect(printed(errSpy)).toContain('Another CodeMie install started');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('stops after a bounded number of attempts when other installs keep winning the lock', async () => {
    vi.mocked(waitForLockRelease).mockImplementation(async (onWait) => { onWait(); });
    vi.mocked(runInstall).mockResolvedValue(LOCK_HELD);

    await run();

    expect(runInstall).toHaveBeenCalledTimes(5);
    expect(printed(errSpy)).toContain('Another CodeMie install started');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('reports the reason with a doctor hint on any other failure and exits non-zero', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'npm exited with code 1' });

    await run();

    const err = printed(errSpy);
    expect(err).toContain('npm exited with code 1');
    expect(err).toContain('codemie doctor');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
