import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveSessionGitContext = vi.fn();
const detectGitRemoteRepo = vi.fn();
const saveSession = vi.fn();

vi.mock('../../../../utils/processes.js', () => ({
  resolveSessionGitContext: (dir: string) => resolveSessionGitContext(dir),
  detectGitRemoteRepo: (dir: string) => detectGitRemoteRepo(dir),
  normalizeBranch: (v?: string) => (v && v.trim() && v.trim() !== 'HEAD' ? v.trim() : undefined),
  processStartedAt: () => 1,
}));

vi.mock('../../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../SessionStore.js', () => ({
  SessionStore: vi.fn(function (this: Record<string, unknown>) {
    this.loadSession = vi.fn().mockResolvedValue(null);
    this.saveSession = saveSession;
  }),
}));

import { ensureSessionFile } from '../ensure-session.js';

const CTX = { root: '/work/repo', repository: 'acme/repo', branch: 'feature/x' };

async function run(env: NodeJS.ProcessEnv = {}) {
  await ensureSessionFile('sid', { CODEMIE_PROVIDER: 'p', ...env }, 'opencode');
  return saveSession.mock.calls[0][0];
}

describe('ensureSessionFile git context', () => {
  beforeEach(() => {
    resolveSessionGitContext.mockReset().mockResolvedValue(CTX);
    detectGitRemoteRepo.mockReset().mockResolvedValue(undefined);
    saveSession.mockReset();
  });

  it('stores the repo root when launched in a subfolder of a repo', async () => {
    const saved = await run();
    expect(saved.workingDirectory).toBe(CTX.root);
    expect(saved.repository).toBe(CTX.repository);
    expect(saved.gitBranch).toBe(CTX.branch);
  });

  it('keeps process.cwd() when not in a git repo', async () => {
    resolveSessionGitContext.mockResolvedValue(undefined);
    const saved = await run();
    expect(saved.workingDirectory).toBe(process.cwd());
    expect(saved.gitBranch).toBeUndefined();
  });

  it('falls back to remote detection on the launch dir when nothing else gives a repository', async () => {
    resolveSessionGitContext.mockResolvedValue(undefined);
    detectGitRemoteRepo.mockResolvedValue('acme/legacy');
    expect((await run()).repository).toBe('acme/legacy');
  });

  it('lets CODEMIE_REPOSITORY and CODEMIE_GIT_BRANCH from env win', async () => {
    const saved = await run({ CODEMIE_REPOSITORY: 'env/repo', CODEMIE_GIT_BRANCH: 'env-branch' });
    expect(saved.repository).toBe('env/repo');
    expect(saved.gitBranch).toBe('env-branch');
  });

  it('drops a "HEAD" env branch and uses the resolved branch', async () => {
    const saved = await run({ CODEMIE_GIT_BRANCH: 'HEAD' });
    expect(saved.gitBranch).toBe(CTX.branch);
  });
});
