import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  normalizeBranch,
  resetSessionGitContextCache,
  resolveSessionGitContext,
} from '../processes.js';

// Real git, no mocks (pattern of processes-git-branch.test.ts).
const dirs: string[] = [];
let emptyGitConfig = '';
const savedGitEnv: Record<string, string | undefined> = {};

function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', env, timeout: 10_000 }
  )
    .toString()
    .trim();
}

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'codemie-session-git-')));
  dirs.push(dir);
  return dir;
}

async function clone(parent: string, name: string, remote?: string): Promise<string> {
  const dir = join(parent, name);
  await mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'feature/inner');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

describe('normalizeBranch', () => {
  it.each([['HEAD'], [''], ['  '], [undefined]])('maps %j to undefined', (value) => {
    expect(normalizeBranch(value as string | undefined)).toBeUndefined();
  });

  it('passes a real branch through', () => {
    expect(normalizeBranch('main')).toBe('main');
  });
});

describe('resolveSessionGitContext (real git)', () => {
  beforeAll(async () => {
    emptyGitConfig = join(await tempDir(), 'empty-gitconfig');
    await writeFile(emptyGitConfig, '');
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) {
        savedGitEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
  });

  beforeEach(() => {
    resetSessionGitContextCache();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedGitEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })));
  });

  it('resolves root, repository and branch of a clone inside a non-git parent', async () => {
    const parent = await tempDir();
    const inner = await clone(parent, 'inner', 'https://github.com/Acme/Inner.git');

    expect(await resolveSessionGitContext(inner)).toEqual({
      root: inner,
      repository: 'acme/inner',
      branch: 'feature/inner',
    });
  });

  it('resolves the repo root from a subfolder', async () => {
    const parent = await tempDir();
    const inner = await clone(parent, 'inner', 'https://github.com/acme/inner.git');
    const sub = join(inner, 'src', 'deep');
    await mkdir(sub, { recursive: true });

    const ctx = await resolveSessionGitContext(sub);
    expect(ctx?.root).toBe(inner);
    expect(ctx?.repository).toBe('acme/inner');
  });

  it('returns undefined for a parent without a repository', async () => {
    const parent = await tempDir();
    expect(await resolveSessionGitContext(parent)).toBeUndefined();
  });

  it('reports no branch on a detached HEAD', async () => {
    const parent = await tempDir();
    const inner = await clone(parent, 'inner', 'https://github.com/acme/inner.git');
    git(inner, 'checkout', '-q', '--detach');

    const ctx = await resolveSessionGitContext(inner);
    expect(ctx?.root).toBe(inner);
    expect(ctx?.branch).toBeUndefined();
  });

  it('ignores a root equal to the home directory', async () => {
    const parent = await tempDir();
    const inner = await clone(parent, 'inner');
    vi.spyOn(os, 'homedir').mockReturnValue(inner);

    expect(await resolveSessionGitContext(inner)).toBeUndefined();
  });
});
