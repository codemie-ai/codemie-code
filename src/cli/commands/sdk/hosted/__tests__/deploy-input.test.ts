import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';

const { readDeployInput, checkDeployInput, buildArtifact, DeployInputRefusedError } = await import('../deploy-input.js');
const { ConfigurationError, PathSecurityError } = await import('@/utils/errors.js');

/** The limits a live platform reports in `capabilities().limits`. */
const LIVE_LIMITS: Record<string, unknown> = {
  html_bytes: 20971520,
  zip_bytes: 104857600,
  expanded_bytes: 524288000,
  file_bytes: 52428800,
  files: 5000,
};

let base: string;
/** The working directory as written: a link to realWork inside an un-realpathed tmpdir (Review Focus 1). */
let work: string;
let realWork: string;
let outside: string;

function without(limits: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(limits).filter(([k]) => k !== key));
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

async function writeZip(name: string, files: Zippable): Promise<void> {
  await writeFile(path.join(realWork, name), zipSync(files));
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'hosted-input-'));
  realWork = path.join(base, 'real-work');
  await mkdir(realWork);
  realWork = await realpath(realWork);
  work = path.join(base, 'work-link');
  await symlink(realWork, work, 'dir');
  outside = path.join(base, 'outside');
  await mkdir(outside);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('deploy input limits', () => {
  it('passes a folder against the live limits and refuses it as limits unavailable without zip_bytes', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': '<h1>hi</h1>', 'assets/app.js': 'console.log(1)' });

    const input = await readDeployInput('site', work, LIVE_LIMITS);

    expect(input.kind).toBe('folder');
    expect(input.filename).toBe('site.zip');
    expect(checkDeployInput(input, LIVE_LIMITS)).toEqual([]);
    const refusals = checkDeployInput(input, without(LIVE_LIMITS, 'zip_bytes'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('limits unavailable');
    expect(refusals[0]).toContain('zip_bytes');
  });

  it('refuses an HTML page as limits unavailable when html_bytes is missing', async () => {
    await writeFile(path.join(realWork, 'page.html'), '<p>x</p>');

    const error = await readDeployInput('page.html', work, without(LIVE_LIMITS, 'html_bytes')).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DeployInputRefusedError);
    expect((error as InstanceType<typeof DeployInputRefusedError>).refusals[0]).toContain('limits unavailable');
  });

  it('names the files limit when a folder holds more files than it allows', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': '<p>a</p>', 'b.html': '<p>b</p>' });

    const input = await readDeployInput('site', work, LIVE_LIMITS);
    const refusals = checkDeployInput(input, { ...LIVE_LIMITS, files: 1 });

    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('files limit 1');
  });

  it('names the file_bytes and expanded_bytes limits', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': 'x'.repeat(40), 'big.js': 'y'.repeat(60) });

    const input = await readDeployInput('site', work, LIVE_LIMITS);
    const refusals = checkDeployInput(input, { ...LIVE_LIMITS, file_bytes: 50, expanded_bytes: 90 });

    expect(refusals).toHaveLength(2);
    expect(refusals.find((r) => r.includes('file_bytes limit 50'))).toContain('big.js');
    expect(refusals.find((r) => r.includes('expanded_bytes limit 90'))).toBeDefined();
  });

  it('refuses an HTML file or a ZIP over its byte limit before reading it', async () => {
    const page = path.join(realWork, 'page.html');
    await writeFile(page, 'x'.repeat(100));
    await chmod(page, 0o000);
    await writeZip('site.zip', { 'index.html': strToU8('x'.repeat(100)) });

    const html = await readDeployInput('page.html', work, { ...LIVE_LIMITS, html_bytes: 10 }).catch((e: unknown) => e);
    const zip = await readDeployInput('site.zip', work, { ...LIVE_LIMITS, zip_bytes: 10 }).catch((e: unknown) => e);

    expect(html).toBeInstanceOf(DeployInputRefusedError);
    expect((html as Error).message).toContain('html_bytes limit 10');
    expect(zip).toBeInstanceOf(DeployInputRefusedError);
    expect((zip as Error).message).toContain('zip_bytes limit 10');
  });

  it('checks the packed folder against zip_bytes', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': '<h1>packed</h1>' });
    const limits = { ...LIVE_LIMITS, zip_bytes: 10 };

    const input = await readDeployInput('site', work, limits);
    const { bytes } = await buildArtifact(input);
    const refusals = checkDeployInput(input, limits);

    expect(bytes.length).toBeGreaterThan(10);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('zip_bytes limit 10');
  });

  it('applies no limit when the limits are empty, but still refuses entries the platform rejects', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': 'x'.repeat(100), 'b.html': 'y', '.env': 'A=1' });
    await writeFile(path.join(realWork, 'page.html'), 'z'.repeat(100));

    const folder = await readDeployInput('site', work, {});
    await buildArtifact(folder);
    const page = await readDeployInput('page.html', work, {});

    const refusals = checkDeployInput(folder, {});
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('.env');
    expect(checkDeployInput(page, {})).toEqual([]);
  });
});

describe('deploy input entries', () => {
  it('refuses dot-prefixed and .map entries, leaves .DS_Store uncounted, and lists links unfollowed', async () => {
    const site = path.join(realWork, 'site');
    await writeFiles(site, { '.env': 'SECRET=1', 'a.js.map': '{}', 'ok.html': '<p>ok</p>', '.DS_Store': 'meta' });
    await writeFile(path.join(outside, 'secret.txt'), 'outside');
    await symlink(path.join(outside, 'secret.txt'), path.join(site, 'out-link'));

    const input = await readDeployInput('site', work, LIVE_LIMITS);
    // Three counted files (.env, a.js.map, ok.html): a counted .DS_Store or link would go over files: 3.
    const refusals = checkDeployInput(input, { ...LIVE_LIMITS, files: 3 });

    expect(input.links).toEqual(['out-link']);
    expect(input.entries.map((e) => e.path)).not.toContain('out-link');
    expect(input.entries.find((e) => e.path === '.DS_Store')?.metadata).toBe(true);
    expect(refusals).toHaveLength(2);
    expect(refusals.find((r) => r.startsWith('.env'))).toBeDefined();
    expect(refusals.find((r) => r.startsWith('a.js.map'))).toBeDefined();
    expect(refusals.join('\n')).not.toContain('.DS_Store');
  });

  it('names a dot-prefixed folder once', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': '<p/>', '.git/HEAD': 'ref', '.git/config': 'x' });

    const refusals = checkDeployInput(await readDeployInput('site', work, LIVE_LIMITS), LIVE_LIMITS);

    expect(refusals).toHaveLength(1);
    expect(refusals[0].startsWith('.git/')).toBe(true);
  });

  it('counts only the files of a ZIP: no directory entries and no __MACOSX metadata', async () => {
    await writeZip('site.zip', {
      'index.html': strToU8('<p>x</p>'),
      assets: { 'app.js': strToU8('console.log(1)') },
      '__MACOSX/._x.html': strToU8('meta'),
    });

    const input = await readDeployInput('site.zip', work, LIVE_LIMITS);

    expect(input.kind).toBe('zip');
    expect(input.entries.map((e) => e.path).sort()).toEqual(['__MACOSX/._x.html', 'assets/app.js', 'index.html']);
    expect(input.entries.find((e) => e.path === '__MACOSX/._x.html')?.metadata).toBe(true);
    expect(checkDeployInput(input, { ...LIVE_LIMITS, files: 2 })).toEqual([]);
    expect((await input.entries.find((e) => e.path === 'index.html')!.read()).toString()).toBe('<p>x</p>');
    expect((await input.entries.find((e) => e.path === 'assets/app.js')!.read()).toString()).toBe('console.log(1)');
  });

  it('inflates no ZIP entry until it is read, so the limits refuse an archive before any inflation', async () => {
    const files: Zippable = {};
    for (let i = 0; i < 6; i++) files[`page${i}.html`] = [strToU8(`<p>${'x'.repeat(200)}</p>`), { level: 9 }];
    const zip = Buffer.from(zipSync(files));
    // Break the compressed data of every entry: reading one now fails, listing must not.
    for (let i = 0; i < zip.length - 4; i++) {
      if (zip.readUInt32LE(i) !== 0x04034b50) continue;
      const nameLength = zip.readUInt16LE(i + 26);
      const extraLength = zip.readUInt16LE(i + 28);
      zip[i + 30 + nameLength + extraLength] = 0xff;
    }
    await writeFile(path.join(realWork, 'site.zip'), zip);

    const input = await readDeployInput('site.zip', work, LIVE_LIMITS);

    expect(input.entries).toHaveLength(6);
    expect(checkDeployInput(input, { ...LIVE_LIMITS, files: 5 })).toEqual(['6 files, over the files limit 5']);
    await expect(input.entries[0].read()).rejects.toThrow();
  });

  it('refuses ZIP entries that fail the platform path rule', async () => {
    const refused = ['con.html', 'LPT1.txt.html', '_Platform/x.html', 'a%20b.html', 'dir./x.html', 'a\\b.html', 'é.html'];
    const files: Zippable = { 'index.html': strToU8('<p/>') };
    for (const name of refused) files[name] = strToU8('x');
    await writeZip('site.zip', files);

    const refusals = checkDeployInput(await readDeployInput('site.zip', work, LIVE_LIMITS), LIVE_LIMITS);

    expect(refusals).toHaveLength(refused.length);
    for (const name of refused) {
      expect(refusals.find((r) => r.startsWith(name))).toBeDefined();
    }
  });
});

describe('deploy input path', () => {
  it('accepts inputs inside a working directory reached through a link', async () => {
    await writeFile(path.join(realWork, 'page.html'), '<p>x</p>');

    const relative = await readDeployInput('page.html', work, LIVE_LIMITS);
    const absolute = await readDeployInput(path.join(realWork, 'page.html'), work, LIVE_LIMITS);

    expect(relative.kind).toBe('html');
    expect(relative.filename).toBe('page.html');
    expect(relative.entries).toHaveLength(1);
    expect((await relative.entries[0].read()).toString()).toBe('<p>x</p>');
    expect(absolute.kind).toBe('html');
  });

  it('refuses an input that is itself a link, even to a file inside the working directory', async () => {
    await writeFile(path.join(realWork, 'page.html'), '<p>x</p>');
    await symlink(path.join(realWork, 'page.html'), path.join(realWork, 'alias.html'));
    await mkdir(path.join(realWork, 'site'));
    await symlink(path.join(realWork, 'site'), path.join(realWork, 'site-link'), 'dir');

    await expect(readDeployInput('alias.html', work, LIVE_LIMITS)).rejects.toBeInstanceOf(PathSecurityError);
    await expect(readDeployInput('site-link/', work, LIVE_LIMITS)).rejects.toBeInstanceOf(PathSecurityError);
  });

  it('refuses an input outside the working directory, also one reached through a linked folder', async () => {
    await writeFile(path.join(outside, 'page.html'), '<p>x</p>');
    await symlink(outside, path.join(realWork, 'linked-dir'), 'dir');

    await expect(readDeployInput('../outside/page.html', work, LIVE_LIMITS)).rejects.toBeInstanceOf(PathSecurityError);
    await expect(readDeployInput(path.join(outside, 'page.html'), work, LIVE_LIMITS)).rejects.toBeInstanceOf(
      PathSecurityError,
    );
    await expect(readDeployInput('linked-dir/page.html', work, LIVE_LIMITS)).rejects.toBeInstanceOf(PathSecurityError);
  });

  it('accepts upper-case PAGE.HTML and SITE.ZIP', async () => {
    await writeFile(path.join(realWork, 'PAGE.HTML'), '<p>upper</p>');
    await writeZip('SITE.ZIP', { 'index.html': strToU8('<p/>') });

    const page = await readDeployInput('PAGE.HTML', work, LIVE_LIMITS);
    const site = await readDeployInput('SITE.ZIP', work, LIVE_LIMITS);

    expect(page.kind).toBe('html');
    expect(site.kind).toBe('zip');
    expect(checkDeployInput(page, LIVE_LIMITS)).toEqual([]);
    expect(checkDeployInput(site, LIVE_LIMITS)).toEqual([]);
    const artifact = await buildArtifact(page);
    expect(artifact.filename).toBe('PAGE.HTML');
    expect(artifact.bytes.toString()).toBe('<p>upper</p>');
    expect((await buildArtifact(site)).filename).toBe('SITE.ZIP');
  });

  it('refuses a missing input and an unsupported file type', async () => {
    await writeFile(path.join(realWork, 'notes.txt'), 'x');

    await expect(readDeployInput('missing.html', work, LIVE_LIMITS)).rejects.toBeInstanceOf(ConfigurationError);
    await expect(readDeployInput('notes.txt', work, LIVE_LIMITS)).rejects.toBeInstanceOf(ConfigurationError);
  });
});

describe('buildArtifact', () => {
  it('packs a folder compressed, its contents at the root, NFC names, without metadata or links', async () => {
    const site = path.join(realWork, 'dist');
    await writeFiles(site, {
      'index.html': '<h1>x</h1>',
      'assets/app.js': 'console.log(1)',
      'é.html': 'nfd',
      '.DS_Store': 'meta',
    });
    await symlink(path.join(site, 'index.html'), path.join(site, 'again.html'));

    const input = await readDeployInput('dist', work, LIVE_LIMITS);
    const { bytes, filename } = await buildArtifact(input);
    const methods: number[] = [];
    const unpacked = unzipSync(bytes, {
      filter: (file) => {
        methods.push(file.compression);
        return true;
      },
    });

    expect(filename).toBe('dist.zip');
    expect(Object.keys(unpacked).sort()).toEqual(['assets/app.js', 'index.html', 'é.html']);
    expect(Buffer.from(unpacked['index.html']).toString()).toBe('<h1>x</h1>');
    expect(methods.every((m) => m === 8)).toBe(true);
    expect(input.links).toEqual(['again.html']);
    expect(input.artifact).toBe(bytes);
    expect((await buildArtifact(input)).bytes).toBe(bytes);
  });

  it('refuses an entry whose folder was swapped for a link to outside after the walk', async () => {
    await writeFiles(path.join(realWork, 'site'), { 'index.html': '<p/>', 'sub/page.html': 'inside' });
    await writeFile(path.join(outside, 'page.html'), 'outside');
    const input = await readDeployInput('site', work, LIVE_LIMITS);
    await rm(path.join(realWork, 'site', 'sub'), { recursive: true });
    await symlink(outside, path.join(realWork, 'site', 'sub'), 'dir');

    await expect(buildArtifact(input)).rejects.toBeInstanceOf(PathSecurityError);
    expect(input.artifact).toBeUndefined();
  });

  it('packs a large file and several small ones with identical contents, all deflated', async () => {
    const site = path.join(realWork, 'big');
    await mkdir(site);
    const large = Buffer.concat([Buffer.alloc(100000, 'abc'), randomBytes(80000)]);
    const contents: Record<string, Buffer> = { 'bundle.js': large, 'index.html': Buffer.from('<h1>x</h1>'.repeat(50)) };
    for (let i = 0; i < 6; i++) {
      contents[`parts/p${i}.txt`] = Buffer.from(`part ${i} `.repeat(200));
    }
    for (const [name, data] of Object.entries(contents)) {
      await mkdir(path.dirname(path.join(site, name)), { recursive: true });
      await writeFile(path.join(site, name), data);
    }
    expect(large.length).toBeGreaterThanOrEqual(160000);

    const { bytes } = await buildArtifact(await readDeployInput('big', work, LIVE_LIMITS));
    const methods: number[] = [];
    const unpacked = unzipSync(bytes, {
      filter: (file) => {
        methods.push(file.compression);
        return true;
      },
    });

    expect(Object.keys(unpacked).sort()).toEqual(Object.keys(contents).sort());
    for (const [name, data] of Object.entries(contents)) {
      expect(Buffer.from(unpacked[name]).equals(data)).toBe(true);
    }
    expect(methods).toHaveLength(Object.keys(contents).length);
    expect(methods.every((m) => m === 8)).toBe(true);
  });
});
