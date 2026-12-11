import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../types.js';

const resolveSessionGitContext = vi.fn();

vi.mock('../../../../utils/processes.js', () => ({
  resolveSessionGitContext: (dir: string) => resolveSessionGitContext(dir),
}));

vi.mock('../../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { applyFirstResolvingCwd } from '../apply-session-git-context.js';

const CLONE = { root: '/work/parent/clone', repository: 'acme/clone', branch: 'feature/x' };
const OTHER = { root: '/work/other', repository: 'acme/other', branch: 'main' };

function store(record: Partial<Session> | null) {
  return {
    loadSession: vi.fn().mockResolvedValue(record),
    saveSession: vi.fn().mockResolvedValue(undefined),
  };
}

function resolverOf(map: Record<string, unknown>): void {
  resolveSessionGitContext.mockImplementation(async (dir: string) => map[dir]);
}

describe('applyFirstResolvingCwd', () => {
  beforeEach(() => {
    resolveSessionGitContext.mockReset();
  });

  it('applies only the first candidate that resolves, as one unit', async () => {
    resolverOf({ '/work/parent/clone': CLONE, '/work/other': OTHER });
    const s = store({ sessionId: 's1', workingDirectory: '/work/parent', gitBranch: 'stale' });

    const changed = await applyFirstResolvingCwd(s as never, 's1', ['/work/parent', '/work/parent/clone', '/work/other']);

    expect(changed).toBe(true);
    expect(s.saveSession).toHaveBeenCalledTimes(1);
    expect(s.saveSession.mock.calls[0][0]).toMatchObject({
      workingDirectory: CLONE.root,
      repository: CLONE.repository,
      gitBranch: CLONE.branch,
    });
  });

  it('drops a stale branch when the resolved repo has none (detached HEAD)', async () => {
    resolverOf({ '/work/parent/clone': { root: CLONE.root, repository: CLONE.repository } });
    const s = store({ sessionId: 's1', workingDirectory: '/work/parent', gitBranch: 'stale' });

    await applyFirstResolvingCwd(s as never, 's1', ['/work/parent/clone']);

    expect(s.saveSession.mock.calls[0][0].gitBranch).toBeUndefined();
  });

  it('does nothing when no candidate resolves', async () => {
    resolverOf({});
    const s = store({ sessionId: 's1', workingDirectory: '/work/parent' });

    expect(await applyFirstResolvingCwd(s as never, 's1', ['/work/parent', '/elsewhere'])).toBe(false);
    expect(s.saveSession).not.toHaveBeenCalled();
  });

  it('does nothing when the record already resolves to a repository', async () => {
    resolverOf({ '/work/other': OTHER, '/work/parent/clone': CLONE });
    const s = store({ sessionId: 's1', workingDirectory: '/work/other' });

    expect(await applyFirstResolvingCwd(s as never, 's1', ['/work/parent/clone'])).toBe(false);
    expect(s.saveSession).not.toHaveBeenCalled();
  });

  it('does nothing without a record or candidates', async () => {
    resolverOf({ '/work/parent/clone': CLONE });
    expect(await applyFirstResolvingCwd(store(null) as never, 's1', ['/work/parent/clone'])).toBe(false);
    expect(await applyFirstResolvingCwd(store({ workingDirectory: '/x' }) as never, 's1', [])).toBe(false);
  });
});
