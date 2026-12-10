import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveProjectRoot, findRepoRoot } from '../project-root.js';

describe('project-root', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'proot-')));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('resolveProjectRoot without bound keeps walking to an ancestor .git', () => {
    mkdirSync(join(tmp, '.git'));
    mkdirSync(join(tmp, 'a', 'b'), { recursive: true });
    expect(resolveProjectRoot(join(tmp, 'a', 'b'))).toBe(tmp);
  });

  it('ignores a .git above the stop bound', () => {
    mkdirSync(join(tmp, '.git'));
    const sub = join(tmp, 'parent', 'clone', 'sub');
    mkdirSync(sub, { recursive: true });
    expect(findRepoRoot(sub, join(tmp, 'parent'))).toBeUndefined();
  });

  it('finds a .git file (worktree/submodule) below the bound', () => {
    mkdirSync(join(tmp, '.git'));
    const sub = join(tmp, 'parent', 'clone', 'sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(tmp, 'parent', 'clone', '.git'), 'gitdir: x');
    expect(findRepoRoot(sub, join(tmp, 'parent'))).toBe(join(tmp, 'parent', 'clone'));
  });

  it('examines the start dir when it equals the bound', () => {
    mkdirSync(join(tmp, '.git'));
    expect(findRepoRoot(tmp, tmp)).toBe(tmp);
  });

  it('returns undefined when start is not under the bound', () => {
    mkdirSync(join(tmp, 'x'));
    mkdirSync(join(tmp, 'y'));
    mkdirSync(join(tmp, 'y', '.git'));
    expect(findRepoRoot(join(tmp, 'x'), join(tmp, 'y'))).toBeUndefined();
  });

  it('resolveProjectRoot with a bound delegates and falls back to startDir', () => {
    mkdirSync(join(tmp, '.git'));
    const sub = join(tmp, 'parent', 'sub');
    mkdirSync(sub, { recursive: true });
    expect(resolveProjectRoot(sub, join(tmp, 'parent'))).toBe(sub);
  });
});
