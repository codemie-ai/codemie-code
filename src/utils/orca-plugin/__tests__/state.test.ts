/**
 * Orca plugin state: package-root marker and one-time offers, under a temp CODEMIE_HOME.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  PLUGIN_KEY,
  claimInstallOffer,
  queuePluginSync,
  pluginSyncPending,
  finishPluginSync,
  writePackageRootMarker,
} from '../state.js';

let home: string;
let saved: string | undefined;

beforeEach(async () => {
  saved = process.env.CODEMIE_HOME;
  home = await mkdtemp(join(tmpdir(), 'orca-state-'));
  process.env.CODEMIE_HOME = home;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = saved;
  await rm(home, { recursive: true, force: true });
});

const readMarker = async () => JSON.parse(await readFile(join(home, 'orca-plugin.json'), 'utf8'));

describe('writePackageRootMarker', () => {
  it('writes { packageRoot } to <CODEMIE_HOME>/orca-plugin.json', async () => {
    await writePackageRootMarker('/pkg/one');
    expect(await readMarker()).toEqual({ packageRoot: '/pkg/one' });
  });

  it('follows a changed package root', async () => {
    await writePackageRootMarker('/pkg/one');
    await writePackageRootMarker('/pkg/two');
    expect(await readMarker()).toEqual({ packageRoot: '/pkg/two' });
  });

  it('defaults to the real package root of this module', async () => {
    await writePackageRootMarker();
    const { packageRoot } = await readMarker();
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('@codemieai/code');
  });

  it('records the stable global package instead of a version folder', async () => {
    const KEY = Symbol.for('codemie.install-identity');
    const globals = globalThis as unknown as Record<symbol, unknown>;
    const versionRoot = (version: string) => join(home, 'versions', version, 'node_modules', '@codemieai', 'code');
    globals[KEY] = {
      stableEntry: '/global/code/bin/codemie.js',
      globalRoot: '/global/code',
      codeRoot: versionRoot('1.2.3'),
      version: '1.2.3',
      invokedAs: 'codemie',
    };
    try {
      vi.resetModules();
      const fresh = await import('../state.js');
      await fresh.writePackageRootMarker();
      expect(await readMarker()).toEqual({ packageRoot: '/global/code' });
      // The installer names the folder it just activated, which is not the one its own code runs from.
      await fresh.writePackageRootMarker(versionRoot('1.2.4'));
      expect(await readMarker()).toEqual({ packageRoot: '/global/code' });
    } finally {
      delete globals[KEY];
    }
  });

  it('leaves no temp files behind', async () => {
    await writePackageRootMarker('/pkg/one');
    expect(await readdir(home)).toEqual(['orca-plugin.json']);
  });
});

describe('first install', () => {
  it('only one concurrent terminal can claim the offer, even after an upgrade', async () => {
    const results = await Promise.all([claimInstallOffer(), claimInstallOffer()]);
    expect(results.sort()).toEqual([false, true]);
    await writePackageRootMarker('/another/version');
    expect(await claimInstallOffer()).toBe(false);
  });

  it.each([PLUGIN_KEY, 'local.codemie-budget'])('honors a legacy refusal for %s forever', async key => {
    await writeFile(join(home, 'orca-plugin-declined.json'), JSON.stringify({ [key]: 'old-version' }));
    expect(await claimInstallOffer()).toBe(false);
  });

  it('resumes only a pending install and clears completed work', async () => {
    expect(await pluginSyncPending()).toBe(false);
    await queuePluginSync();
    expect(await pluginSyncPending()).toBe(true);
    await finishPluginSync();
    expect(await pluginSyncPending()).toBe(false);
  });
});
