import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';

const client = vi.hoisted(() => ({
  hostedApplications: {
    capabilities: vi.fn(),
    createApplication: vi.fn(),
    startVersion: vi.fn(),
  },
}));

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => client) };
});
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { loadExternalLoads } = await import('../external-loads.js');

class ExitError extends Error {
  constructor(public code: number | undefined) {
    super(`exit ${code}`);
  }
}

let dir: string;
let cwdSpy: ReturnType<typeof vi.spyOn>;
let out: string[];
let err: string[];

async function run(...args: string[]): Promise<{ stdout: string; stderr: string; exit?: number }> {
  out = [];
  err = [];
  let exit: number | undefined;
  try {
    await createHostedAppsSubcommand().parseAsync(['deploy', ...args], { from: 'user' });
  } catch (e) {
    if (e instanceof ExitError) exit = e.code;
    else throw e;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), exit };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'deploy-dry-'));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
  client.hostedApplications.capabilities.mockReset().mockResolvedValue({
    create: true,
    view: true,
    limits: { html_bytes: 1000, zip_bytes: 100000, files: 5, file_bytes: 1000, expanded_bytes: 100000 },
  });
  client.hostedApplications.createApplication.mockReset();
  client.hostedApplications.startVersion.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  cwdSpy.mockRestore();
  await rm(dir, { recursive: true, force: true });
});

describe('deploy --dry-run', () => {
  it('reports other sites for a page and calls no write', async () => {
    await writeFile(path.join(dir, 'page.html'), '<script src="https://cdn.test/a.js"></script>');
    const res = await run('page.html', '--dry-run', '--json');
    expect(res.exit).toBeUndefined();
    const doc = JSON.parse(res.stdout);
    expect(doc.dry_run).toBe(true);
    expect(doc.other_sites).toEqual([{ host: 'cdn.test', count: 1 }]);
    expect(client.hostedApplications.createApplication).not.toHaveBeenCalled();
    expect(client.hostedApplications.startVersion).not.toHaveBeenCalled();
  });

  it('reports the hosts an inline script calls, as html-report --hosted does, but not window.open links', async () => {
    await writeFile(
      path.join(dir, 'page.html'),
      '<script>fetch("https://api.test/data"); window.open("https://docs.test/guide", "_blank");</script>',
    );
    const doc = JSON.parse((await run('page.html', '--dry-run', '--json')).stdout);
    expect(doc.other_sites).toEqual([{ host: 'api.test', count: 1 }]);
    expect(doc).not.toHaveProperty('scan_warning');
  });

  it('exits 1 naming the limit when the page is over html_bytes', async () => {
    await writeFile(path.join(dir, 'big.html'), 'x'.repeat(2000));
    const res = await run('big.html', '--dry-run');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('html_bytes');
  });

  it('names a symlink in a folder and outputs it as links', async () => {
    await mkdir(path.join(dir, 'site'));
    await writeFile(path.join(dir, 'site', 'index.html'), '<p>hi</p>');
    await symlink(path.join(dir, 'site', 'index.html'), path.join(dir, 'site', 'alias.html'));
    const human = await run('site', '--dry-run');
    expect(human.stderr + human.stdout).toContain('alias.html');
    const json = JSON.parse((await run('site', '--dry-run', '--json')).stdout);
    expect(json.links).toEqual(['alias.html']);
  });

  it('refuses a new app without name, description and project before any request', async () => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('--name');
    expect(client.hostedApplications.capabilities).not.toHaveBeenCalled();
    expect(client.hostedApplications.createApplication).not.toHaveBeenCalled();
  });

  it('asks for one missing flag in the singular', async () => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html', '--name', 'x', '--description', 'y');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('A new app needs --project. Pass it, or use --app');
  });

  it('asks for several missing flags in the plural', async () => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html', '--name', 'x');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('A new app needs --description and --project. Pass them, or use --app');
  });

  it.each(['folder', 'zip'])('a %s dry run says only the local checks passed, and that the platform checks file types after upload', async (kind) => {
    if (kind === 'folder') {
      await mkdir(path.join(dir, 'site'));
      await writeFile(path.join(dir, 'site', 'index.html'), '<p>hi</p>');
    } else {
      await writeFile(path.join(dir, 'site.zip'), zipSync({ 'index.html': strToU8('<p>hi</p>') }));
    }

    const res = await run(kind === 'folder' ? 'site' : 'site.zip', '--dry-run');

    expect(res.exit).toBeUndefined();
    expect(res.stdout).toContain('passed the local checks');
    expect(res.stdout).toContain('the platform checks the file types (browser build files only) after upload');
    expect(res.stdout).not.toContain('passes the checks');
  });

  it('does not need name, description and project with --dry-run', async () => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html', '--dry-run');
    expect(res.exit).toBeUndefined();
  });

  it('refuses a path together with --version', async () => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html', '--app', 'a1', '--version', 'v1');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('--version');
  });

  it('refuses a missing path without --version, and --version without --app', async () => {
    expect((await run('--app', 'a1')).exit).toBe(1);
    const res = await run('--version', 'v1');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('--app');
  });

  it.each([
    ['--name', 'New name', 'hosted-apps update a1 --name'],
    ['--description', 'New text', 'hosted-apps update a1 --description'],
    ['--project', 'other-project', 'stays in the project it was created in'],
  ])('refuses %s with --app before any request and says what to do instead', async (flag, value, hint) => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    const res = await run('page.html', '--app', 'a1', flag, value);
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain(`${flag} is for a new app`);
    expect(res.stderr).toContain(hint);
    expect(client.hostedApplications.capabilities).not.toHaveBeenCalled();
  });

  it.each([
    ['a dry run', ['page.html', '--dry-run']],
    ['a new app', ['page.html', '--name', 'n', '--description', 'd', '--project', 'p']],
  ])('stops %s when the platform reports hosted apps unavailable, naming its reason', async (_case, args) => {
    await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
    client.hostedApplications.capabilities.mockResolvedValue({
      create: false,
      view: false,
      disabled_reason: 'Application hosting is unavailable',
      launch_policy: null,
      limits: {},
    });
    const res = await run(...args);
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('Hosted apps are not available here (Application hosting is unavailable)');
    expect(res.stdout).not.toContain('passed the local checks');
    expect(client.hostedApplications.createApplication).not.toHaveBeenCalled();
    expect(client.hostedApplications.startVersion).not.toHaveBeenCalled();
  });

  it('refuses --dry-run together with --version before any request', async () => {
    const res = await run('--app', 'a1', '--version', 'v1', '--dry-run');
    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('--dry-run');
    expect(client.hostedApplications.capabilities).not.toHaveBeenCalled();
  });

  it.each(['folder', 'zip'])('adds up the other sites of every page and stylesheet of a %s, skipping metadata', async (kind) => {
    const files: Record<string, string> = {
      'index.html': '<script src="https://cdn.test/a.js"></script>',
      'about.html': '<img src="https://cdn.test/b.png">',
      'style.css': '@import url(https://fonts.test/x.css);',
    };
    if (kind === 'folder') {
      await mkdir(path.join(dir, 'site'));
      for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, 'site', name), text);
    } else {
      const zipped = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]));
      zipped['__MACOSX/._index.html'] = strToU8('<script src="https://meta.test/a.js"></script>');
      await writeFile(path.join(dir, 'site.zip'), zipSync(zipped));
    }

    const res = await run(kind === 'folder' ? 'site' : 'site.zip', '--dry-run', '--json');

    expect(res.exit).toBeUndefined();
    expect(JSON.parse(res.stdout).other_sites).toEqual([
      { host: 'cdn.test', count: 2 },
      { host: 'fonts.test', count: 1 },
    ]);
  });
});

describe('loadExternalLoads', () => {
  it('finds hosts and relative files', async () => {
    const { externalLoads } = await loadExternalLoads();
    const html =
      '<script src="https://cdn.test/a.js"></script><style>@import url(https://fonts.test/x.css);</style><img src="pic.png">';
    const { hosts, files } = externalLoads(html);
    expect(Object.fromEntries(hosts)).toEqual({ 'cdn.test': 1, 'fonts.test': 1 });
    expect([...files]).toEqual(['pic.png']);
  });

  it('build.mjs imports the shared module and no longer defines it', async () => {
    const src = await readFile(
      path.resolve(
        __dirname,
        '../../../../../agents/plugins/claude/plugin/skills/codemie-html-report/scripts/build.mjs',
      ),
      'utf8',
    );
    expect(src).not.toMatch(/function externalLoads/);
    expect(src).toMatch(/import \{[^}]*\bexternalLoads\b[^}]*\} from '\.\/external-loads\.mjs'/);
  });
});
