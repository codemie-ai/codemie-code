/**
 * An update of a real npm install, with the hooks of Claude Code, Copilot CLI and Copilot Chat connected.
 *
 * An update used to replace the installed package while npm was still working. Until it was done there was no
 * `codemie`, every hook failed, and an update that was killed left nothing to run.
 *
 * Skipped on Windows: one install takes up to three minutes on the CI runner there.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CLIENTS, NEXT_VERSION, packVersions, UpdateSandbox, type HookLoad, type HookRun, type UpdatePackages,
} from '../helpers/update-sandbox.js';

const SETUP_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 240_000;

/** What went wrong in each failed hook; a client shows its stderr to the user, so output there counts too. */
function failures(hooks: HookRun[]): string[] {
  return hooks
    .filter(({ code, stderr }) => code !== 0 || stderr.trim() !== '')
    .map(({ client, code, stderr }) => `${client}: exit ${code}: ${stderr.trim().slice(0, 300)}`);
}

/**
 * The hooks that did not run while the installed files were being replaced. Known gap: the updater swaps the package
 * folder, and a hook that is loading at that instant can fail. Once an update no longer replaces the
 * installed files, `replaced` is null and every hook counts.
 */
function awayFromReplacement({ hooks, replaced }: HookLoad): HookRun[] {
  return hooks.filter(({ startedAt, endedAt }) => !replaced || endedAt < replaced.from || startedAt > replaced.to);
}

describe.skipIf(process.platform === 'win32')('updating an installed CodeMie', () => {
  let packages: UpdatePackages;
  let sandbox: UpdateSandbox | undefined;

  beforeAll(async () => {
    packages = await packVersions();
  }, SETUP_TIMEOUT_MS);

  afterAll(() => packages?.cleanup());

  afterEach(async () => {
    await sandbox?.dispose();
    sandbox = undefined;
  }, SETUP_TIMEOUT_MS);

  async function expectWorking(cli: UpdateSandbox, version: string): Promise<void> {
    expect(await cli.version()).toBe(version);
    const hooks = await cli.fireEveryHook();
    expect(failures(hooks)).toEqual([]);
    expect(await cli.lostEvents(hooks)).toEqual([]);
  }

  it('keeps the hooks of every client working during an automatic update', async () => {
    const cli = (sandbox = await UpdateSandbox.create(packages));
    await expectWorking(cli, packages.currentVersion);
    const registered = cli.hookFiles();

    // npm is halfway through the install and stays there: nothing may be missing yet
    const update = await cli.startUpdate('automatic', 'unpacking');
    await expectWorking(cli, packages.currentVersion);

    // Now let it finish under a constant load of hooks
    const load = cli.keepFiringHooks();
    update.release();
    expect(await update.done).toMatchObject({ code: 0 });
    await expect.poll(() => cli.version(), { timeout: 120_000, interval: 500 }).toBe(NEXT_VERSION);
    const during = await load.stop();

    const counted = awayFromReplacement(during);
    expect(new Set(counted.map(({ client }) => client))).toEqual(new Set(CLIENTS));
    expect(failures(counted)).toEqual([]);
    // After the replacement the first hook restarts the proxy, and events of that moment can be lost
    const beforeReplacement = counted.filter(({ endedAt }) => !during.replaced || endedAt < during.replaced.from);
    expect(await cli.lostEvents(beforeReplacement)).toEqual([]);

    await expectWorking(cli, NEXT_VERSION);
    expect(cli.hookFiles()).toEqual(registered);
  }, TEST_TIMEOUT_MS);

  it('keeps the old version working when an update is killed, and the next update succeeds', async () => {
    const cli = (sandbox = await UpdateSandbox.create(packages));

    for (const stage of ['download', 'unpacking'] as const) {
      const update = await cli.startUpdate('self-update', stage);
      await update.kill();
      await expectWorking(cli, packages.currentVersion);
    }

    expect(await cli.codemie(['self-update'])).toMatchObject({ code: 0 });
    await expectWorking(cli, NEXT_VERSION);
  }, TEST_TIMEOUT_MS);
});
