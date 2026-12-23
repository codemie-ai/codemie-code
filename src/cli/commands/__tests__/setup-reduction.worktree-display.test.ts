/**
 * `codemie setup` run from a linked git worktree shows the prompt reduction state of its main checkout, whose
 * git-ignored project setting the worktree does not hold. Real git repositories and worktrees in a temp dir and the
 * real reduction reader; only the interactive prompt is stubbed.
 * @group unit
 */
// @case worktree-prompt-reduction_TC_002
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prompt = vi.fn();
vi.mock('inquirer', () => ({ default: { prompt } }));

const { runAnalyticsReductionStep } = await import('../setup.js');

/** Runs git without the caller's `GIT_*` variables, with a fixed identity and no global config. */
function git(cwd: string, ...args: string[]): void {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('codemie setup reduction state shown from a linked git worktree', () => {
  let base = '';
  let main = '';
  let out = '';

  /** The "Current:" line setup prints from `cwd`; `choice` is the answer given, which keeps or clears the project's own flag. */
  async function currentLine(cwd: string, choice: 'off' | 'project'): Promise<string> {
    out = '';
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      prompt.mockResolvedValueOnce({ reduction: choice });
      await runAnalyticsReductionStep();
    } finally {
      spy.mockRestore();
    }
    return out.split('\n').find((line) => line.includes('Current:')) ?? '';
  }

  beforeEach(() => {
    vi.clearAllMocks();
    out = '';
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out += args.join(' ') + '\n';
    });
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'codemie-wt-setup-')));
    main = path.join(base, 'repo');
    mkdirSync(main);
    git(main, 'init', '-b', 'main');
    writeFileSync(path.join(main, 'README.md'), 'repo\n');
    writeFileSync(path.join(main, '.gitignore'), '.codemie/\n');
    git(main, 'add', '.');
    git(main, 'commit', '-m', 'init');
    mkdirSync(path.join(main, '.codemie'));
    writeFileSync(
      path.join(main, '.codemie', 'codemie-cli.config.json'),
      JSON.stringify({ analytics: { promptReduction: true } })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    ['inside the repository', '.claude/worktrees/feat', 'feat'],
    ['beside the repository', '../repo-sibling', 'sib'],
  ])('tells that the main checkout has reduction on, from a worktree %s', async (_label, worktreePath, branch) => {
    git(main, 'worktree', 'add', worktreePath, '-b', branch);
    const worktree = path.resolve(main, worktreePath);

    expect(await currentLine(main, 'project')).toContain('this project (repo) on'); // repro:precondition
    expect(await currentLine(worktree, 'off')).toContain('main checkout on'); // repro:symptom
  });
});
