import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const processes = await import('../processes.js');
const { createSessionLocationResolver } = await import('../session-location.js');

const dirs: string[] = [];
let emptyGitConfig = '';

function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', env: scrubbedEnv(), timeout: 10_000 }
  ).toString().trim();
}

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'codemie-session-loc-'));
  dirs.push(d);
  return d;
}

async function repo(branch: string): Promise<string> {
  const cwd = await tempDir();
  git(cwd, 'init', '-q', '-b', branch);
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

describe('createSessionLocationResolver (real git)', () => {
  beforeAll(async () => {
    emptyGitConfig = join(await tempDir(), 'empty-gitconfig');
    await import('node:fs/promises').then((fs) => fs.writeFile(emptyGitConfig, ''));
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) delete process.env[key];
    }
  });

  afterAll(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  it('picks the in-repo cwd over a non-git parent and reads its branch', async () => {
    const parent = await tempDir();
    const clone = await repo('feat/x');
    const r = await createSessionLocationResolver().resolve([parent, clone], ['HEAD']);
    expect(r).toEqual({ cwd: clone, branch: 'feat/x' });
  });

  it('picks the latest in-repo cwd', async () => {
    const a = await repo('one');
    const b = await repo('two');
    const r = await createSessionLocationResolver().resolve([a, b], []);
    expect(r).toEqual({ cwd: b, branch: 'two' });
  });

  it('falls back to the first cwd when none is in a repo', async () => {
    const p1 = await tempDir();
    const p2 = await tempDir();
    const r = await createSessionLocationResolver().resolve([p1, p2], []);
    expect(r).toEqual({ cwd: p1, branch: 'Unknown' });
  });

  it('keeps a real recorded branch without probing, even if HEAD is most frequent', async () => {
    const spy = vi.spyOn(processes, 'detectGitBranch');
    const clone = await repo('other');
    const r = await createSessionLocationResolver().resolve(
      [clone],
      ['HEAD', 'HEAD', 'HEAD', 'feat/real', 'feat/real', 'feat/other']
    );
    expect(r.branch).toBe('feat/real');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('gives Unknown for detached HEAD, non-repo and missing path without throwing', async () => {
    const detached = await repo('main');
    git(detached, 'checkout', '-q', '--detach');
    const plain = await tempDir();
    const resolver = createSessionLocationResolver();
    expect((await resolver.resolve([detached], ['HEAD'])).branch).toBe('Unknown');
    expect((await resolver.resolve([plain], ['HEAD'])).branch).toBe('Unknown');
    expect(await resolver.resolve(['/nonexistent/path/xyz'], ['HEAD'])).toEqual({
      cwd: '/nonexistent/path/xyz',
      branch: 'Unknown',
    });
    expect(await resolver.resolve([], [])).toEqual({ cwd: undefined, branch: 'Unknown' });
  });

  it('probes each distinct cwd once and never exceeds the concurrency cap', async () => {
    const repos = await Promise.all([repo('a'), repo('b'), repo('c'), repo('d'), repo('e')]);
    let inFlight = 0;
    let peak = 0;
    const calls: string[] = [];
    const spy = vi.spyOn(processes, 'detectGitBranch').mockImplementation(async (cwd: string) => {
      calls.push(cwd);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return 'b';
    });
    const resolver = createSessionLocationResolver({ concurrency: 2 });
    await Promise.all([
      ...repos.map((c) => resolver.resolve([c], ['HEAD'])),
      ...repos.map((c) => resolver.resolve([c], ['HEAD'])),
    ]);
    expect(calls.sort()).toEqual([...repos].sort());
    expect(peak).toBeLessThanOrEqual(2);
    spy.mockRestore();
  });
});
