/**
 * bin/relaunch.js - the relaunch marker bin/codemie.js still consumes for one release
 *
 * An older launcher relaunches into this release after its in-place update and marks the child
 * with CODEMIE_UPDATE_RELAUNCHED; this launcher must read and clear it. The module under test is
 * the real file, driven in a separate process so the env is real; nothing is mocked.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELAUNCH_URL = pathToFileURL(join(REPO_ROOT, 'bin', 'relaunch.js')).href;
const RUN_TIMEOUT_MS = 20_000;

const DRIVER = `
import * as relay from ${JSON.stringify(RELAUNCH_URL)};
const consumed = relay.consumeRelaunchMarker();
console.log(JSON.stringify({
  consumed,
  after: process.env.CODEMIE_UPDATE_RELAUNCHED ?? null,
  exports: Object.keys(relay).sort(),
}));
`;

interface DriverOutput {
  consumed: boolean;
  after: string | null;
  exports: string[];
}

describe('bin/relaunch.js', () => {
  let dir: string;
  let driverPath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'codemie-relaunch-'));
    driverPath = join(dir, 'driver.mjs');
    writeFileSync(driverPath, DRIVER);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function runDriver(extraEnv: Record<string, string> = {}): Promise<DriverOutput> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CODEMIE_UPDATE_RELAUNCHED;
    Object.assign(env, extraEnv);
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [driverPath], { cwd: dir, env, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`driver did not exit within ${RUN_TIMEOUT_MS}ms\nstderr: ${stderr}`));
      }, RUN_TIMEOUT_MS);
      child.on('error', fail);
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0) fail(new Error(`driver exited with ${code}\nstderr: ${stderr}`));
        else done(JSON.parse(stdout) as DriverOutput);
      });
    });
  }

  it('consumeRelaunchMarker reports and deletes the marker', async () => {
    const withMarker = await runDriver({ CODEMIE_UPDATE_RELAUNCHED: '1' });
    expect(withMarker).toMatchObject({ consumed: true, after: null });
  });

  it('consumeRelaunchMarker reports false without the marker', async () => {
    const without = await runDriver();
    expect(without).toMatchObject({ consumed: false, after: null });
  });

  it('treats a marker other than 1 as absent but still clears it', async () => {
    const other = await runDriver({ CODEMIE_UPDATE_RELAUNCHED: 'yes' });
    expect(other).toMatchObject({ consumed: false, after: null });
  });

  it('no longer exports the relaunch relay', async () => {
    const { exports } = await runDriver();
    expect(exports).toEqual(['RELAUNCH_MARKER', 'consumeRelaunchMarker']);
  });
});
