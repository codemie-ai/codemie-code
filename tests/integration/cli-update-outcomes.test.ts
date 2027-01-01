/**
 * Updates of a real npm install that start or end differently from the usual one: a release that cannot be installed
 * or does not start, a registry set only in npm's global config, and an installed version published earlier.
 *
 * Skipped on Windows: one install takes up to three minutes on the CI runner there.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROKEN_VERSION, expectWorking, NEXT_VERSION, packPublished, packVersions, UpdateSandbox, type UpdatePackages,
} from '../helpers/update-sandbox.js';

const SETUP_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 240_000;

/**
 * The published version to update from. Pinned, so that a new release cannot break the tests of an unrelated change;
 * before a release, run with `UPGRADE_FROM=latest`.
 */
const PUBLISHED_VERSION = process.env.UPGRADE_FROM ?? '0.17.10';

async function expectSelfUpdate(cli: UpdateSandbox, outcome: 'succeeds' | 'fails'): Promise<void> {
  const { code, stdout, stderr } = await cli.codemie(['self-update']);
  expect(code === 0 ? 'succeeds' : 'fails', `exit ${code}\n${stdout}\n${stderr}`).toBe(outcome);
}

describe.skipIf(process.platform === 'win32')('the outcome of an update', () => {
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

  it('keeps the old version when a release cannot be installed or does not start, and takes the next good one', async () => {
    const cli = (sandbox = await UpdateSandbox.create(packages));

    cli.publish(BROKEN_VERSION);
    await expectSelfUpdate(cli, 'fails');
    await expectWorking(cli, packages.currentVersion);
    expect(cli.copiesOf(BROKEN_VERSION)).toEqual([]);

    cli.publish(NEXT_VERSION, { refuseDownloads: true });
    await expectSelfUpdate(cli, 'fails');
    await expectWorking(cli, packages.currentVersion);
    expect(cli.copiesOf(NEXT_VERSION)).toEqual([]);

    cli.publish(NEXT_VERSION);
    await expectSelfUpdate(cli, 'succeeds');
    await expectWorking(cli, NEXT_VERSION);
  }, TEST_TIMEOUT_MS);

  it('downloads from the registry set in the global config of npm', async () => {
    const cli = (sandbox = await UpdateSandbox.create(packages, { registryIn: 'global config' }));

    // The next version exists only in that registry
    cli.publish(NEXT_VERSION);
    await expectSelfUpdate(cli, 'succeeds');
    expect(await cli.version()).toBe(NEXT_VERSION);
  }, TEST_TIMEOUT_MS);

  it(`updates the published ${PUBLISHED_VERSION}, whose registered hooks work with the new version`, async () => {
    const published = await packPublished(PUBLISHED_VERSION, packages);
    const cli = (sandbox = await UpdateSandbox.create(packages, { installed: published }));
    await expectWorking(cli, published.manifest.version);
    const registered = cli.hookFiles();

    cli.publish(NEXT_VERSION);
    await expectSelfUpdate(cli, 'succeeds');

    await expectWorking(cli, NEXT_VERSION);
    expect(cli.hookFiles()).toEqual(registered);
  }, TEST_TIMEOUT_MS);
});
