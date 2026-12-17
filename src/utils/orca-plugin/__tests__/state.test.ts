/**
 * Orca plugin state: package-root marker and declined fingerprints, under a temp CODEMIE_HOME.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  PLUGIN_KEY,
  readDeclinedFingerprint,
  writeDeclinedFingerprint,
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

  it('leaves no temp files behind', async () => {
    await writePackageRootMarker('/pkg/one');
    expect(await readdir(home)).toEqual(['orca-plugin.json']);
  });
});

describe('declined fingerprint', () => {
  it('is none when the file is missing', async () => {
    expect(await readDeclinedFingerprint()).toBeUndefined();
  });

  it('round-trips under the plugin key', async () => {
    await writeDeclinedFingerprint('abc');
    expect(await readDeclinedFingerprint()).toBe('abc');
    const file = (await readdir(home)).find((f) => f !== 'orca-plugin.json')!;
    expect(JSON.parse(await readFile(join(home, file), 'utf8'))).toEqual({ [PLUGIN_KEY]: 'abc' });
  });

  it('replaces the previous fingerprint', async () => {
    await writeDeclinedFingerprint('abc');
    await writeDeclinedFingerprint('def');
    expect(await readDeclinedFingerprint()).toBe('def');
  });

  it('tolerates a corrupt file and recovers on write', async () => {
    await writeDeclinedFingerprint('abc');
    const file = (await readdir(home)).find((f) => f !== 'orca-plugin.json')!;
    await writeFile(join(home, file), '{not json');
    expect(await readDeclinedFingerprint()).toBeUndefined();
    await writeDeclinedFingerprint('x');
    expect(await readDeclinedFingerprint()).toBe('x');
  });

  it('ignores a non-string entry and keeps other keys on write', async () => {
    await writeDeclinedFingerprint('abc');
    const file = (await readdir(home)).find((f) => f !== 'orca-plugin.json')!;
    await writeFile(join(home, file), JSON.stringify({ [PLUGIN_KEY]: 5, other: 'keep' }));
    expect(await readDeclinedFingerprint()).toBeUndefined();
    await writeDeclinedFingerprint('z');
    expect(JSON.parse(await readFile(join(home, file), 'utf8'))).toEqual({ [PLUGIN_KEY]: 'z', other: 'keep' });
  });
});
