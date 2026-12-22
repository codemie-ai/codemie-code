/**
 * Startup auto-update in the background - bin/codemie.js end to end (EPMCDME-19526)
 *
 * When the update check finds a newer release, the command starts a detached installer and runs
 * at once on the installed version: no in-place `npm install -g`, no wait and no relaunch. A failed
 * background install is retried by the next command without asking the registry, and the failure
 * notice is shown once.
 *
 * Runs the real bin/codemie.js from a throwaway copy of the built package, with a fake `npm` that
 * reports a newer version and refuses every install (see tests/helpers/fake-npm-update.ts).
 * Needs `npm run build` first.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isElevatedProcess } from '../../src/utils/self-update/elevation.js';
import { createFakeNpmUpdate, FAKE_NEW_VERSION, type FakeNpmUpdate } from '../helpers/fake-npm-update.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
const WAIT_MS = 30_000;
/** An elevated process never installs updates (GitHub's Windows runners are elevated). */
const ELEVATED = isElevatedProcess();

interface StateFile {
  target: string;
  attempts: number;
  lastReason?: string;
}

describe('startup auto-update in the background', () => {
  let fixture: FakeNpmUpdate;

  beforeAll(() => {
    fixture = createFakeNpmUpdate();
  }, 120_000);

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    fixture.reset();
  });

  function readState(): StateFile | null {
    const file = join(fixture.home, 'versions', 'update-state.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as StateFile) : null;
  }

  /** Waits until the detached installer recorded the failure of attempt `attempts` and let go of the lock. */
  async function waitForFailedAttempt(attempts: number): Promise<StateFile> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const state = readState();
      if (state && state.attempts === attempts && state.lastReason && !existsSync(join(fixture.home, '.update-lock'))) {
        return state;
      }
      await new Promise(done => setTimeout(done, 100));
    }
    throw new Error(`the background installer did not record attempt ${attempts} within ${WAIT_MS}ms`);
  }

  it.skipIf(ELEVATED)('runs the command on the installed version and installs in a detached process (AC1)', async () => {
    const res = await fixture.run(['--version']);

    expect(res.code).toBe(0);
    expect(res.stdout).toContain(REPO_VERSION);
    expect(res.stdout).not.toContain(FAKE_NEW_VERSION);

    const state = await waitForFailedAttempt(1);
    expect(state.target).toBe(FAKE_NEW_VERSION);

    const installs = fixture.npmCalls().filter(args => args[0] === 'install');
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain('--prefix');
    expect(installs[0]).not.toContain('-g');
    // The global copy is never installed over
    const manifest = JSON.parse(readFileSync(join(fixture.pkgDir, 'package.json'), 'utf-8')) as { version: string };
    expect(manifest.version).toBe(REPO_VERSION);
  }, 60_000);

  it.skipIf(ELEVATED)('retries a failed install on the next command without asking the registry, with one notice (AC6)', async () => {
    await fixture.run(['--version']);
    await waitForFailedAttempt(1);
    const viewsBefore = fixture.npmCalls().filter(args => args[0] === 'view').length;

    const second = await fixture.run(['--version']);
    await waitForFailedAttempt(2);
    const third = await fixture.run(['--version']);
    await waitForFailedAttempt(3);

    expect(fixture.npmCalls().filter(args => args[0] === 'view')).toHaveLength(viewsBefore);
    expect(second.stderr).toContain(FAKE_NEW_VERSION);
    expect(second.stderr).toContain('codemie doctor');
    expect(third.stderr).not.toContain('codemie doctor');
    expect(third.code).toBe(0);
  }, 120_000);

  it('a process started with the re-entry marker does not check for an update', async () => {
    // Literal name on purpose: renaming the marker must fail this test
    const res = await fixture.run(['--version'], { env: { CODEMIE_UPDATE_RELAUNCHED: '1' } });

    expect(res.code).toBe(0);
    expect(fixture.npmCalls()).toEqual([]);
  });
});
