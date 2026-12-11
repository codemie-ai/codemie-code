/**
 * SessionStart stores the real inner repository (root, owner/repo, branch) of the reported cwd,
 * and a re-entry never moves a record that already resolves to a repository (EPMCDME-16985).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCodemiePath } from '../../../utils/paths.js';
import { getSessionPath } from '../../../agents/core/session/session-config.js';
import type { BaseHookEvent } from '../../../agents/core/types.js';
import type { HookProcessingConfig } from '../hook.js';

const resolveSessionGitContext = vi.fn();
const detectGitBranch = vi.fn();
const detectGitRemoteRepo = vi.fn();

vi.mock('../../../utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/processes.js')>()),
  resolveSessionGitContext: (dir: string) => resolveSessionGitContext(dir),
  detectGitBranch: (dir: string) => detectGitBranch(dir),
  detectGitRemoteRepo: (dir: string) => detectGitRemoteRepo(dir),
}));

vi.mock('../../../providers/plugins/sso/index.js', () => ({
  MetricsSender: vi.fn(function (this: Record<string, unknown>) {
    this.sendSessionStart = vi.fn().mockResolvedValue(undefined);
    this.sendSessionEnd = vi.fn().mockResolvedValue(undefined);
  }),
}));

const TMP = join(tmpdir(), `codemie-hook-gitctx-test-${process.pid}`);
const CLONE = { root: '/work/parent/clone', repository: 'acme/clone', branch: 'feature/x' };

describe('hook SessionStart git context', () => {
  const baseConfig: Omit<HookProcessingConfig, 'sessionId'> = {
    agentName: 'claude',
    provider: 'ai-run-sso',
    ssoUrl: 'https://sso.example.invalid',
    syncApiUrl: 'https://api.example.invalid',
  };

  beforeEach(() => {
    mkdirSync(TMP, { recursive: true });
    mkdirSync(getCodemiePath('sessions'), { recursive: true });
    resolveSessionGitContext.mockReset();
    detectGitBranch.mockReset().mockResolvedValue(undefined);
    detectGitRemoteRepo.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  async function start(sessionId: string, cwd: string, source = 'startup') {
    const transcriptPath = join(TMP, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, '{"type":"user"}\n');
    const { processEvent } = await import('../hook.js');
    const event = {
      session_id: `claude-${sessionId}`,
      hook_event_name: 'SessionStart',
      transcript_path: transcriptPath,
      permission_mode: 'default',
      cwd,
      source,
    } as unknown as BaseHookEvent;
    await processEvent(event, { ...baseConfig, sessionId });
    return JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
  }

  function cleanup(sessionId: string): void {
    const p = getSessionPath(sessionId);
    if (existsSync(p)) rmSync(p, { force: true });
  }

  it('writes root, repository and branch of an inner clone as one unit', async () => {
    const id = 'gitctx-inner';
    cleanup(id);
    resolveSessionGitContext.mockResolvedValue(CLONE);

    const saved = await start(id, '/work/parent/clone/src');

    expect(saved.workingDirectory).toBe(CLONE.root);
    expect(saved.repository).toBe(CLONE.repository);
    expect(saved.gitBranch).toBe(CLONE.branch);
    cleanup(id);
  });

  it('keeps the reported cwd and the old detection when nothing resolves', async () => {
    const id = 'gitctx-unresolved';
    cleanup(id);
    resolveSessionGitContext.mockResolvedValue(undefined);
    detectGitBranch.mockResolvedValue('HEAD');
    detectGitRemoteRepo.mockResolvedValue('acme/legacy');

    const saved = await start(id, '/work/parent');

    expect(saved.workingDirectory).toBe('/work/parent');
    expect(saved.repository).toBe('acme/legacy');
    expect(saved.gitBranch).toBeUndefined();
    cleanup(id);
  });

  it('re-entry leaves a record that already resolves unchanged', async () => {
    const id = 'gitctx-reentry-keep';
    cleanup(id);
    resolveSessionGitContext.mockImplementation(async (dir: string) =>
      dir === CLONE.root || dir === '/work/other/inner' ? { ...CLONE, root: dir } : undefined);
    await start(id, CLONE.root);

    const saved = await start(id, '/work/other/inner', 'compact');

    expect(saved.workingDirectory).toBe(CLONE.root);
    expect(saved.repository).toBe(CLONE.repository);
    expect(saved.gitBranch).toBe(CLONE.branch);
    cleanup(id);
  });

  it('re-entry over a record that does not resolve updates all three fields together', async () => {
    const id = 'gitctx-reentry-update';
    cleanup(id);
    resolveSessionGitContext.mockResolvedValue(undefined);
    await start(id, '/work/parent');

    resolveSessionGitContext.mockImplementation(async (dir: string) => (dir === CLONE.root ? CLONE : undefined));
    const saved = await start(id, CLONE.root, 'compact');

    expect(saved.workingDirectory).toBe(CLONE.root);
    expect(saved.repository).toBe(CLONE.repository);
    expect(saved.gitBranch).toBe(CLONE.branch);
    cleanup(id);
  });
});
