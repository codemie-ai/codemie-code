/**
 * Bundled plugin folder: location and content fingerprint.
 * @group unit
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { mkdtemp, mkdir, rm, writeFile, utimes } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { BUNDLED_PLUGIN_DIR, fingerprintBundled } from '../bundled.js';
import { PLUGIN_KEY } from '../state.js';

const dirs: string[] = [];
async function tempDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bundled-fp-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('BUNDLED_PLUGIN_DIR', () => {
  it('points at the shipped codemie plugin folder', () => {
    const manifest = JSON.parse(readFileSync(join(BUNDLED_PLUGIN_DIR, 'orca-plugin.json'), 'utf8'));
    expect(manifest.id).toBe('codemie');
    expect(PLUGIN_KEY).toBe(`local.${manifest.id}`);
  });
});

describe('fingerprintBundled', () => {
  it('is a stable sha256 hex digest', async () => {
    const dir = await tempDir({ 'a.txt': 'one', 'sub/b.txt': 'two' });
    const fp = await fingerprintBundled(dir);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprintBundled(dir)).toBe(fp);
  });

  it('changes when content changes', async () => {
    const a = await tempDir({ 'a.txt': 'one' });
    const b = await tempDir({ 'a.txt': 'two' });
    expect(await fingerprintBundled(a)).not.toBe(await fingerprintBundled(b));
  });

  it('changes when a file is renamed or added', async () => {
    const a = await tempDir({ 'a.txt': 'one' });
    const b = await tempDir({ 'b.txt': 'one' });
    const c = await tempDir({ 'a.txt': 'one', 'c.txt': '' });
    const fa = await fingerprintBundled(a);
    expect(fa).not.toBe(await fingerprintBundled(b));
    expect(fa).not.toBe(await fingerprintBundled(c));
  });

  it('does not depend on mtime or directory location', async () => {
    const a = await tempDir({ 'a.txt': 'one', 'sub/b.txt': 'two' });
    const b = await tempDir({ 'sub/b.txt': 'two', 'a.txt': 'one' });
    await utimes(join(a, 'a.txt'), new Date(1000), new Date(1000));
    expect(await fingerprintBundled(a)).toBe(await fingerprintBundled(b));
  });

  it('fingerprints the real bundled folder by default', async () => {
    expect(await fingerprintBundled()).toBe(await fingerprintBundled(BUNDLED_PLUGIN_DIR));
  });
});
