import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDirname } from '@/utils/paths.js';

const SCRIPTS = join(getDirname(import.meta.url), '..', 'plugin', 'skills', 'codemie-html-report', 'scripts');
const BUILD = join(SCRIPTS, 'build.mjs');

interface Loads {
  hosts: Map<string, number>;
  files: Set<string>;
}
const { hostedLoads } = (await import(pathToFileURL(join(SCRIPTS, 'external-loads.mjs')).href)) as {
  hostedLoads: (html: string) => Loads;
};

const page = (body: string): string =>
  `<!doctype html><html><head><title>t</title><style>/* __CODEMIE_CSS__ */</style></head><body><p>Hello</p>${body}</body></html>`;

describe('hostedLoads', () => {
  it('counts the hosts that inline scripts call', () => {
    const { hosts } = hostedLoads('<script>fetch("https://api.test/x")</script>');
    expect(hosts.has('api.test')).toBe(true);
  });

  it('ignores relative network calls', () => {
    const { hosts, files } = hostedLoads('<script>fetch("/api")</script>');
    expect(hosts.size).toBe(0);
    expect(files.size).toBe(0);
  });

  it('counts WebSocket, sendBeacon, import() and .open calls', () => {
    const { hosts } = hostedLoads(
      `<script>new WebSocket('wss://ws.test/s'); navigator.sendBeacon("//beacon.test/b"); import('https://esm.test/m.js'); x.open("GET","http://xhr.test/r")</script>`,
    );
    expect([...hosts.keys()].sort()).toEqual(['beacon.test', 'esm.test', 'ws.test', 'xhr.test']);
  });

  it('does not count window.open links, which open a page rather than load one', () => {
    const { hosts } = hostedLoads(
      `<script>button.onclick = () => window.open("https://docs.test/guide", "_blank"); open('//help.test/faq');</script>`,
    );
    expect([...hosts.keys()]).toEqual([]);
  });

  it('counts static imports, workers and sources written into inline scripts as absolute URLs', () => {
    const { hosts } = hostedLoads(
      `<script type="module">import { a } from "https://esm.test/a.js"; import 'https://side.test/s.js'; export * from "//re.test/x.js";</script>` +
        `<script>new Worker('https://worker.test/w.js'); new SharedWorker("https://shared.test/s.js"); new Image().src = 'https://pixel.test/p.gif'; el.src="//img.test/i.png";</script>`,
    );
    expect([...hosts.keys()].sort()).toEqual([
      'esm.test',
      'img.test',
      'pixel.test',
      're.test',
      'shared.test',
      'side.test',
      'worker.test',
    ]);
  });

  it('leaves relative static imports, workers and sources alone', () => {
    const { hosts } = hostedLoads(`<script type="module">import x from "./x.js"; img.src = "/a.png"; new Worker('w.js');</script>`);
    expect(hosts.size).toBe(0);
  });

  it('keeps what externalLoads finds', () => {
    const { hosts } = hostedLoads('<script src="https://cdn.test/a.js"></script>');
    expect(hosts.has('cdn.test')).toBe(true);
  });
});

describe('build.mjs --hosted', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'html-hosted-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const build = async (html: string, flags: string[]): Promise<{ status: number | null; out: string }> => {
    const src = join(dir, 'p.html');
    await writeFile(src, html);
    const r = spawnSync(process.execPath, [BUILD, src, '--out', join(dir, 'built.html'), '--no-layout', ...flags], {
      encoding: 'utf8',
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it('refuses --hosted together with --cdn', async () => {
    const r = await build(page(''), ['--hosted', '--cdn']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('cannot be combined');
  });

  it('exits 2 and names the host when a script calls another site', async () => {
    const r = await build(page('<script>fetch("https://api.test/x")</script>'), ['--hosted']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('Not ready for hosting');
    expect(r.out).toContain('api.test');
  });

  it('exits 0 for a page that loads nothing', async () => {
    const r = await build(page(''), ['--hosted']);
    expect(r.status).toBe(0);
  });

  it('keeps the exit code of a build without --hosted for a page that loads a CDN', async () => {
    const r = await build(page('<script src="https://cdn.test/a.js"></script>'), []);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('Not ready for hosting');
  });
});
