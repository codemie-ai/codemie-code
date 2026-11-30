import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const detectGitBranch = vi.fn();
vi.mock('../processes.js', () => ({ detectGitBranch: (d: string) => detectGitBranch(d) }));

describe('SessionGitResolver', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sgr-')));
    detectGitBranch.mockReset();
    detectGitBranch.mockResolvedValue('feature/x');
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('predicates', async () => {
    const m = await import('../session-git-resolver.js');
    expect(m.isHeadLiteral('HEAD')).toBe(true);
    expect(m.isHeadLiteral('head')).toBe(false);
    expect(m.sanitizeBranch('HEAD')).toBeUndefined();
    expect(m.sanitizeBranch('main')).toBe('main');
    expect(m.validDirectory('relative/x')).toBeUndefined();
    expect(m.validDirectory(join(tmp, 'missing'))).toBeUndefined();
    writeFileSync(join(tmp, 'f'), '');
    expect(m.validDirectory(join(tmp, 'f'))).toBeUndefined();
    expect(m.validDirectory(tmp)).toBe(tmp);
  });

  it('AC1/AC4: resolves subfolder to repo root below a non-git parent', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    const parent = join(tmp, 'parent');
    const sub = join(parent, 'repo', 'src');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(parent, 'repo', '.git'), 'gitdir: x');
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: sub, bound: parent }]);
    expect(r.get(sub, parent)).toEqual({ project: join(parent, 'repo'), branch: 'feature/x' });
  });

  it('AC4: ignores a repo above the bound and at home', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    mkdirSync(join(tmp, '.git'));
    const parent = join(tmp, 'parent');
    mkdirSync(parent);
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: parent }, { dir: tmp }]);
    expect(r.get(parent)).toEqual({ project: parent });
    expect(r.get(tmp)).toEqual({ project: tmp });
    expect(detectGitBranch).not.toHaveBeenCalled();
  });

  it('AC6: invalid dirs are skipped without throwing', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: 'rel' }, { dir: join(tmp, 'gone') }, {}]);
    expect(r.get('rel')).toBeUndefined();
    expect(r.get(join(tmp, 'gone'))).toBeUndefined();
    expect(r.get(undefined)).toBeUndefined();
    expect(r.get(tmp)).toBeUndefined(); // unprepared
  });

  it('AC8: git failure falls back and looks up once per distinct dir', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    detectGitBranch.mockRejectedValue(new Error('timeout'));
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: repo }, { dir: repo }]);
    await r.prepare([{ dir: repo }]);
    expect(detectGitBranch).toHaveBeenCalledTimes(1);
    expect(r.get(repo)).toEqual({ project: repo });
  });

  it('HEAD branch from git becomes undefined', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    detectGitBranch.mockResolvedValue('HEAD');
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: repo }]);
    expect(r.get(repo)).toEqual({ project: repo, branch: undefined });
  });

  it('CR-004: keeps the found repo root when branch lookup throws', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    const repo = join(tmp, 'repo');
    const sub = join(repo, 'src');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sub);
    detectGitBranch.mockRejectedValue(new Error('timeout'));
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: sub }]);
    expect(r.get(sub)).toEqual({ project: repo });
  });

  it('CR-002: a .git above the recorded bound is ignored', async () => {
    const { SessionGitResolver } = await import('../session-git-resolver.js');
    mkdirSync(join(tmp, '.git'));
    const bound = join(tmp, 'a');
    const deep = join(bound, 'b');
    mkdirSync(deep, { recursive: true });
    const r = new SessionGitResolver({ home: tmp });
    await r.prepare([{ dir: deep, bound }]);
    expect(r.get(deep, bound)).toEqual({ project: deep });
  });
});
