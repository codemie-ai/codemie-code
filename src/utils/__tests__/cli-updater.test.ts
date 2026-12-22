import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs/promises';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { dir: mkdtempSync(join(tmpdir(), 'codemie-cli-updater-')) };
});

vi.mock('../logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));

vi.mock('../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../paths.js')>()),
  getCodemiePath: vi.fn((...parts: string[]) => path.join(home.dir, ...parts))
}));

vi.mock('../processes.js', () => ({
  getLatestVersion: vi.fn(),
  spawnDetached: vi.fn(() => 4242)
}));

vi.mock('../npm-prefix.js', () => ({
  getNpmPrefixArgs: vi.fn(async () => [])
}));

vi.mock('../active-cli.js', () => ({
  verifyActiveCli: vi.fn(async () => ({ status: 'current' })),
  formatStaleWarning: vi.fn(() => [])
}));

vi.mock('../self-update/installer.js', () => ({
  runInstall: vi.fn()
}));

vi.mock('../self-update/update-eligibility.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../self-update/update-eligibility.js')>()),
  isNpmGlobalInstall: vi.fn(async () => true),
  updateBlocker: vi.fn(async () => null)
}));

vi.mock('../self-update/elevation.js', () => ({ isElevatedProcess: vi.fn(() => false) }));

vi.mock('../self-update/update-lock.js', () => ({
  readLockHolder: vi.fn(async () => null),
  isLockLive: vi.fn(() => true),
  waitForLockRelease: vi.fn(async () => undefined)
}));

vi.mock('../self-update/update-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../self-update/update-state.js')>()),
  readUpdateState: vi.fn(async () => null),
  clearUpdateState: vi.fn(async () => undefined),
  markNoticeShown: vi.fn(async () => undefined)
}));

const promptMock = vi.hoisted(() => vi.fn());
vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));

import { getLatestVersion, spawnDetached } from '../processes.js';
import { runInstall } from '../self-update/installer.js';
import { isNpmGlobalInstall, updateBlocker } from '../self-update/update-eligibility.js';
import { isElevatedProcess } from '../self-update/elevation.js';
import { readLockHolder, isLockLive, waitForLockRelease } from '../self-update/update-lock.js';
import { readUpdateState, clearUpdateState, markNoticeShown, type UpdateState } from '../self-update/update-state.js';
import { codeRoot, installIdentity } from '../install-identity.js';
import { SelfUpdateError } from '../errors.js';
import { updateCli, isCodemieConnectInstall, checkAndPromptForUpdate } from '../cli-updater.js';

const lastCheckFile = (): string => path.join(home.dir, '.last-update-check');
const elevatedNoticeFile = (): string => path.join(home.dir, '.update-elevated-notice');

afterAll(() => {
  rmSync(home.dir, { recursive: true, force: true });
});

function state(overrides: Partial<UpdateState> = {}): UpdateState {
  return { target: '999.0.0', attempts: 1, startedAt: Date.now(), ...overrides };
}

describe('checkAndPromptForUpdate (background installer)', () => {
  const originalAutoUpdate = process.env.CODEMIE_AUTO_UPDATE;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    rmSync(lastCheckFile(), { force: true });
    rmSync(elevatedNoticeFile(), { force: true });
    delete process.env.CODEMIE_AUTO_UPDATE;
    vi.mocked(readUpdateState).mockResolvedValue(null);
    vi.mocked(readLockHolder).mockResolvedValue(null);
    vi.mocked(isLockLive).mockReturnValue(true);
    vi.mocked(isNpmGlobalInstall).mockResolvedValue(true);
    vi.mocked(updateBlocker).mockResolvedValue(null);
    vi.mocked(isElevatedProcess).mockReturnValue(false);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAutoUpdate === undefined) delete process.env.CODEMIE_AUTO_UPDATE;
    else process.env.CODEMIE_AUTO_UPDATE = originalAutoUpdate;
  });

  const installerArgs = (target: string): unknown[] => [
    process.execPath,
    [path.join(codeRoot(), 'dist', 'utils', 'self-update', 'installer-main.js'), target, installIdentity().globalRoot],
    { windowsHide: true }
  ];

  it('starts the detached installer for a newer version and does not wait for the install', async () => {
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

    await expect(checkAndPromptForUpdate()).resolves.toBeUndefined();

    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawnDetached).mock.calls[0]).toEqual(installerArgs('999.0.0'));
    expect(runInstall).not.toHaveBeenCalled();
    // The check time waits for the outcome: a failed install is retried on the next command
    expect(existsSync(lastCheckFile())).toBe(false);
  });

  it('retries a pending target from the state without asking the registry', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ attempts: 2, lastReason: 'npm failed', noticeShownFor: '999.0.0' }));

    await checkAndPromptForUpdate();

    expect(getLatestVersion).not.toHaveBeenCalled();
    expect(vi.mocked(spawnDetached).mock.calls[0]).toEqual(installerArgs('999.0.0'));
    expect(existsSync(lastCheckFile())).toBe(false);
  });

  it('leaves a pending target to the regular check once a check time newer than its attempt was saved', async () => {
    // The installer saves it when it cannot count an attempt: the attempt limit could never end the retries
    vi.mocked(readUpdateState).mockResolvedValue(state({ attempts: 1, startedAt: Date.now() - 60_000, noticeShownFor: '999.0.0' }));
    writeFileSync(lastCheckFile(), String(Date.now()), 'utf-8');

    await checkAndPromptForUpdate();

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(getLatestVersion).not.toHaveBeenCalled();
  });

  it('prints no failure notice in an elevated process, whose state write would lock the user out', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ lastReason: 'npm failed' }));
    vi.mocked(isElevatedProcess).mockReturnValue(true);
    vi.mocked(updateBlocker).mockResolvedValue('elevated');

    await checkAndPromptForUpdate();

    expect(markNoticeShown).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join(' ')).not.toContain('could not update');
  });

  it('starts nothing and skips the registry while another install holds the lock', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state());
    vi.mocked(readLockHolder).mockResolvedValue({ pid: 1, token: 't', heartbeatAt: Date.now() });
    vi.mocked(isLockLive).mockReturnValue(true);
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

    await checkAndPromptForUpdate();

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(getLatestVersion).not.toHaveBeenCalled();
    expect(existsSync(lastCheckFile())).toBe(false);
  });

  it('treats a stale lock as free', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state());
    vi.mocked(readLockHolder).mockResolvedValue({ pid: 1, token: 't', heartbeatAt: 0 });
    vi.mocked(isLockLive).mockReturnValue(false);

    await checkAndPromptForUpdate();

    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('saves the check time when no newer version exists', async () => {
    vi.mocked(getLatestVersion).mockResolvedValue('0.0.1');

    await checkAndPromptForUpdate();

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(existsSync(lastCheckFile())).toBe(true);
  });

  it('saves the check time once the retries are used up, and starts nothing', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(
      state({ attempts: 4, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
    );

    await checkAndPromptForUpdate();

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(getLatestVersion).not.toHaveBeenCalled();
    expect(existsSync(lastCheckFile())).toBe(true);
  });

  it('waits for the next 24 h check after the retries are used up', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(
      state({ attempts: 4, startedAt: Date.now() - 60_000, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
    );
    writeFileSync(lastCheckFile(), String(Date.now()), 'utf-8');
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

    await checkAndPromptForUpdate();

    expect(getLatestVersion).not.toHaveBeenCalled();
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('tries the target again when the next 24 h check is due after the retries were used up', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(
      state({ attempts: 4, startedAt: 1000, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
    );
    writeFileSync(lastCheckFile(), '2000', 'utf-8');
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

    await checkAndPromptForUpdate();

    expect(getLatestVersion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawnDetached).mock.calls[0]).toEqual(installerArgs('999.0.0'));
  });

  it('drops a pending target the running version already reached and checks as usual', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ target: '0.0.1' }));
    vi.mocked(getLatestVersion).mockResolvedValue('0.0.1');

    await checkAndPromptForUpdate();

    expect(clearUpdateState).toHaveBeenCalledTimes(1);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(getLatestVersion).toHaveBeenCalledTimes(1);
  });

  it('prints no failure notice for a target the running version already reached', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ target: '0.0.1', lastReason: 'npm failed' }));
    vi.mocked(getLatestVersion).mockResolvedValue('0.0.1');

    await checkAndPromptForUpdate();

    expect(errSpy).not.toHaveBeenCalled();
    expect(markNoticeShown).not.toHaveBeenCalled();
    expect(clearUpdateState).toHaveBeenCalledTimes(1);
  });

  it('keeps a reached state, without a notice, while an install is still running', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ target: '0.0.1', lastReason: 'npm failed' }));
    vi.mocked(readLockHolder).mockResolvedValue({ pid: 1, token: 't', heartbeatAt: Date.now() });

    await checkAndPromptForUpdate();

    expect(errSpy).not.toHaveBeenCalled();
    expect(clearUpdateState).not.toHaveBeenCalled();
  });

  it('starts nothing and saves the check time when this install must not update itself', async () => {
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');
    vi.mocked(updateBlocker).mockResolvedValue('not-global');

    await checkAndPromptForUpdate();

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    expect(existsSync(lastCheckFile())).toBe(true);
  });

  it.each(['true', 'false'])(
    'does nothing in a checkout or a project copy, and leaves the global install its check time (CODEMIE_AUTO_UPDATE=%s)',
    async (value) => {
      process.env.CODEMIE_AUTO_UPDATE = value;
      vi.mocked(isNpmGlobalInstall).mockResolvedValue(false);
      vi.mocked(readUpdateState).mockResolvedValue(state({ lastReason: 'npm failed' }));
      vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

      await checkAndPromptForUpdate();

      expect(getLatestVersion).not.toHaveBeenCalled();
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(promptMock).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
      expect(existsSync(lastCheckFile())).toBe(false);
    }
  );

  it.each(['true', 'false'])(
    'tells an elevated user once per target that CodeMie does not update itself (CODEMIE_AUTO_UPDATE=%s)',
    async (value) => {
      process.env.CODEMIE_AUTO_UPDATE = value;
      vi.mocked(updateBlocker).mockResolvedValue('elevated');
      vi.mocked(isElevatedProcess).mockReturnValue(true);
      vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');

      await checkAndPromptForUpdate();
      expect(existsSync(lastCheckFile())).toBe(true);
      rmSync(lastCheckFile());
      await checkAndPromptForUpdate();

      expect(getLatestVersion).toHaveBeenCalledTimes(2);
      expect(errSpy).toHaveBeenCalledTimes(1);
      const printed = String(errSpy.mock.calls[0][0]);
      expect(printed).toContain('999.0.0');
      expect(printed).toContain('npm install -g @codemieai/code');
      expect(printed).not.toContain('sudo');

      rmSync(lastCheckFile());
      vi.mocked(getLatestVersion).mockResolvedValue('999.1.0');
      await checkAndPromptForUpdate();

      expect(errSpy).toHaveBeenCalledTimes(2);
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(promptMock).not.toHaveBeenCalled();
      expect(runInstall).not.toHaveBeenCalled();
    }
  );

  it('prints the failure notice with the doctor hint once per target', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ attempts: 1, lastReason: 'npm failed' }));

    await checkAndPromptForUpdate();

    const printed = errSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(printed).toContain('999.0.0');
    expect(printed).toContain('codemie doctor');
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(markNoticeShown).toHaveBeenCalledWith('999.0.0');
  });

  it('prints the failure notice for an interrupted attempt (no reason recorded, no live install)', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ attempts: 1 }));

    await checkAndPromptForUpdate();

    const printed = errSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(printed).toContain('999.0.0');
    expect(printed).toContain('codemie doctor');
    expect(markNoticeShown).toHaveBeenCalledWith('999.0.0');
  });

  it('does not print the notice for an attempt still running', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(state({ attempts: 1 }));
    vi.mocked(readLockHolder).mockResolvedValue({ pid: 1, token: 't', heartbeatAt: Date.now() });

    await checkAndPromptForUpdate();

    expect(errSpy).not.toHaveBeenCalled();
  });

  it('saves the check time when the installer process cannot start, so the next command does not ask again', async () => {
    vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');
    vi.mocked(spawnDetached).mockReturnValueOnce(-1);

    await checkAndPromptForUpdate();
    await checkAndPromptForUpdate();

    expect(existsSync(lastCheckFile())).toBe(true);
    expect(getLatestVersion).toHaveBeenCalledTimes(1);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('does not print the notice again for the same target', async () => {
    vi.mocked(readUpdateState).mockResolvedValue(
      state({ attempts: 2, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
    );

    await checkAndPromptForUpdate();

    expect(errSpy).not.toHaveBeenCalled();
    expect(markNoticeShown).not.toHaveBeenCalled();
  });

  describe('with CODEMIE_AUTO_UPDATE=false', () => {
    beforeEach(() => {
      process.env.CODEMIE_AUTO_UPDATE = 'false';
      vi.mocked(getLatestVersion).mockResolvedValue('999.0.0');
    });

    it('installs in the foreground when accepted and goes on with the command', async () => {
      promptMock.mockResolvedValue({ shouldUpdate: true });
      vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '999.0.0' });

      await checkAndPromptForUpdate();

      expect(runInstall).toHaveBeenCalledWith('999.0.0', expect.objectContaining({ foreground: true }));
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      const printed = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(printed).toContain('next command');
      expect(existsSync(lastCheckFile())).toBe(true);
    });

    it('reports a failed foreground install', async () => {
      promptMock.mockResolvedValue({ shouldUpdate: true });
      vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'npm exited with 1' });

      await checkAndPromptForUpdate();

      const printed = [...logSpy.mock.calls, ...errSpy.mock.calls].map((call) => call.join(' ')).join('\n');
      expect(printed).toContain('npm exited with 1');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('installs nothing when declined', async () => {
      promptMock.mockResolvedValue({ shouldUpdate: false });

      await checkAndPromptForUpdate();

      expect(runInstall).not.toHaveBeenCalled();
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(existsSync(lastCheckFile())).toBe(true);
    });

    it('does not ask again on the next command after an aborted prompt', async () => {
      promptMock.mockRejectedValue(new Error('User force closed the prompt'));

      await checkAndPromptForUpdate();
      await checkAndPromptForUpdate();

      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(runInstall).not.toHaveBeenCalled();
    });

    describe('after an accepted update failed', () => {
      const failedAt = Date.now() - 60_000;

      beforeEach(() => {
        // The check time is saved before the prompt, so the accepted attempt starts after it
        writeFileSync(lastCheckFile(), String(failedAt - 1_000), 'utf-8');
        vi.mocked(readUpdateState).mockResolvedValue(
          state({ attempts: 1, startedAt: failedAt, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
        );
      });

      it('offers it again on the next command, without asking the registry', async () => {
        promptMock.mockResolvedValue({ shouldUpdate: true });
        vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '999.0.0' });

        await checkAndPromptForUpdate();

        expect(getLatestVersion).not.toHaveBeenCalled();
        expect(promptMock).toHaveBeenCalledTimes(1);
        expect(runInstall).toHaveBeenCalledWith('999.0.0', expect.objectContaining({ foreground: true }));
        expect(spawnDetached).not.toHaveBeenCalled();
      });

      it.each([
        ['declined', () => promptMock.mockResolvedValue({ shouldUpdate: false })],
        ['aborted', () => promptMock.mockRejectedValue(new Error('User force closed the prompt'))]
      ])('waits for the 24 h check once the retry is %s', async (_answer, arrange) => {
        arrange();

        await checkAndPromptForUpdate();
        await checkAndPromptForUpdate();

        expect(promptMock).toHaveBeenCalledTimes(1);
        expect(runInstall).not.toHaveBeenCalled();
        expect(getLatestVersion).not.toHaveBeenCalled();
      });

      it('returns to the 24 h check after 3 failed retries', async () => {
        vi.mocked(readUpdateState).mockResolvedValue(
          state({ attempts: 4, startedAt: failedAt, lastReason: 'npm failed', noticeShownFor: '999.0.0' })
        );
        // An old check, so only the used-up branch keeps this command from asking the registry
        writeFileSync(lastCheckFile(), '1000', 'utf-8');

        await checkAndPromptForUpdate();
        await checkAndPromptForUpdate();

        expect(promptMock).not.toHaveBeenCalled();
        expect(getLatestVersion).not.toHaveBeenCalled();
      });
    });

    it('does not start the background installer for a pending target', async () => {
      vi.mocked(readUpdateState).mockResolvedValue(state({ noticeShownFor: '999.0.0', lastReason: 'x' }));
      writeFileSync(lastCheckFile(), String(Date.now()), 'utf-8');

      await checkAndPromptForUpdate();

      expect(spawnDetached).not.toHaveBeenCalled();
      expect(promptMock).not.toHaveBeenCalled();
    });
  });
});

describe('updateCli', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('installs through the foreground installer', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '1.2.3' });

    await updateCli('1.2.3', true);

    expect(runInstall).toHaveBeenCalledWith('1.2.3', expect.objectContaining({ foreground: true }));
  });

  it('waits for a running install, says so, then installs instead of asking to rerun', async () => {
    const logs: string[] = [];
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
    vi.mocked(waitForLockRelease).mockImplementation(async (onWait: () => void) => { onWait(); });
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '1.2.3' });

    await updateCli('1.2.3', false);

    expect(waitForLockRelease).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toContain('already installing');
    expect(runInstall).toHaveBeenCalledWith('1.2.3', expect.objectContaining({ foreground: true }));
    expect(logs.join('\n')).not.toContain('Run the command again');
  });

  it('throws with the installer reason on failure', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'EACCES' });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const error: unknown = await updateCli('1.2.3', true).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SelfUpdateError);
    expect((error as Error).message).toBe('EACCES');
  });

  it('says that a hand install won, without advice to install over it', async () => {
    const printed: string[] = [];
    const print = (...args: unknown[]): void => { printed.push(args.join(' ')); };
    vi.mocked(console.log).mockImplementation(print);
    vi.spyOn(console, 'error').mockImplementation(print);
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'the global package changed', skipped: 'global-changed' });

    await expect(updateCli('1.2.3', false)).rejects.toBeInstanceOf(SelfUpdateError);

    expect(printed.join('\n')).toContain('the global package changed');
    expect(printed.join('\n')).toContain('codemie --version');
    expect(printed.join('\n')).not.toContain('npm install -g');
    expect(printed.join('\n')).not.toContain('codemie doctor');
  });
});

describe('CodeMie Connect install detection', () => {
  const originalAutoUpdate = process.env.CODEMIE_AUTO_UPDATE;

  function setMarker(present: boolean): void {
    vi.spyOn(fs, 'access').mockImplementation(async (target) => {
      if (String(target).endsWith('codemie-connect.json') && present) return;
      throw new Error('ENOENT');
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAutoUpdate === undefined) {
      delete process.env.CODEMIE_AUTO_UPDATE;
    } else {
      process.env.CODEMIE_AUTO_UPDATE = originalAutoUpdate;
    }
  });

  it('isCodemieConnectInstall is true when the marker exists', async () => {
    setMarker(true);
    await expect(isCodemieConnectInstall()).resolves.toBe(true);
  });

  it('isCodemieConnectInstall is false when the marker is absent', async () => {
    setMarker(false);
    await expect(isCodemieConnectInstall()).resolves.toBe(false);
  });

  describe('when the code runs from a version folder behind the global package', () => {
    const KEY = Symbol.for('codemie.install-identity');
    const globalRoot = '/global/lib/node_modules/@codemieai/code';

    beforeEach(() => {
      (globalThis as Record<symbol, unknown>)[KEY] = {
        stableEntry: `${globalRoot}/bin/codemie.js`,
        globalRoot,
        codeRoot: '/home/u/.codemie/versions/1.2.3/node_modules/@codemieai/code',
        version: '1.2.3',
        invokedAs: 'codemie'
      };
      vi.resetModules();
    });

    afterEach(() => {
      delete (globalThis as Record<symbol, unknown>)[KEY];
    });

    it('isCodemieConnectInstall reads the marker beside the global package', async () => {
      const marker = path.join(globalRoot, 'codemie-connect.json');
      const access = vi.spyOn(fs, 'access').mockImplementation(async (target) => {
        if (String(target) === marker) return;
        throw new Error('ENOENT');
      });
      const { isCodemieConnectInstall: fresh } = await import('../cli-updater.js');

      await expect(fresh()).resolves.toBe(true);
      expect(access).toHaveBeenCalledWith(marker);
    });

    it('getCurrentCliVersion is the version of the running code', async () => {
      const { getCurrentCliVersion } = await import('../cli-updater.js');

      await expect(getCurrentCliVersion()).resolves.toBe('1.2.3');
    });
  });

  it.each(['true', 'false'])(
    'checkAndPromptForUpdate does nothing in Connect (CODEMIE_AUTO_UPDATE=%s)',
    async (value) => {
      process.env.CODEMIE_AUTO_UPDATE = value;
      setMarker(true);
      const writeSpy = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined);
      const readSpy = vi.spyOn(fs, 'readFile');

      await expect(checkAndPromptForUpdate()).resolves.toBeUndefined();

      expect(getLatestVersion).not.toHaveBeenCalled();
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(runInstall).not.toHaveBeenCalled();
      expect(readUpdateState).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();
    }
  );
});
