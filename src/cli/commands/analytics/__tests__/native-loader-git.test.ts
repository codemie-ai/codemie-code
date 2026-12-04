/** Native loader: project/branch resolved from the session's real repo (EPMCDME-16985). */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { synthesizeRawSession } from '../native-loader.js';
import { SessionGitResolver } from '../../../../utils/session-git-resolver.js';

describe('native-loader git resolution', () => {
  let root: string;
  let repo: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'native-git-')));
    repo = join(root, 'launch', 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    execSync('git init -q -b feature/real', { cwd: repo });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const descriptor = { sessionId: 's', filePath: '/logs/s.jsonl', projectPath: '/decoded/hint', createdAt: 1, updatedAt: 2, agentName: 'claude' };
  const claude = (cwd: string, gitBranch: string) =>
    ({
      sessionId: 's',
      agentName: 'claude',
      metadata: {},
      messages: [
        { type: 'user', timestamp: '2026-06-08T10:00:00Z', cwd, gitBranch },
        { type: 'assistant', timestamp: '2026-06-08T10:01:00Z', cwd, gitBranch, message: { role: 'assistant', model: 'm' } },
      ],
    }) as never;

  it('Claude: subfolder cwd with HEAD branch resolves to repo root and real branch', async () => {
    const resolver = new SessionGitResolver();
    await resolver.prepare([{ dir: join(repo, 'src'), bound: descriptor.projectPath }]);
    const raw = synthesizeRawSession('claude', descriptor, claude(join(repo, 'src'), 'HEAD'), resolver);
    expect(raw.startEvent!.data.workingDirectory).toBe(repo);
    expect(raw.deltas[0].gitBranch).toBe('feature/real');
  });

  it('Claude: a real recorded branch is kept', async () => {
    const resolver = new SessionGitResolver();
    await resolver.prepare([{ dir: join(repo, 'src'), bound: descriptor.projectPath }]);
    const raw = synthesizeRawSession('claude', descriptor, claude(join(repo, 'src'), 'other'), resolver);
    expect(raw.deltas[0].gitBranch).toBe('other');
  });

  it('Claude: nonexistent cwd keeps the recorded cwd and drops HEAD', async () => {
    const gone = join(root, 'gone');
    const resolver = new SessionGitResolver();
    await resolver.prepare([{ dir: gone, bound: descriptor.projectPath }]);
    const raw = synthesizeRawSession('claude', descriptor, claude(gone, 'HEAD'), resolver);
    expect(raw.startEvent!.data.workingDirectory).toBe(gone);
    expect(raw.deltas[0].gitBranch).toBeUndefined();
  });

  it('Codex: metadata projectPath resolves to the repo root', async () => {
    const resolver = new SessionGitResolver();
    await resolver.prepare([{ dir: join(repo, 'src'), bound: descriptor.projectPath }]);
    const parsed = { sessionId: 's', agentName: 'codex', metadata: { projectPath: join(repo, 'src'), branch: 'HEAD' }, messages: [] } as never;
    const raw = synthesizeRawSession('codex', { ...descriptor, agentName: 'codex' }, parsed, resolver);
    expect(raw.startEvent!.data.workingDirectory).toBe(repo);
    expect(raw.deltas[0].gitBranch).toBe('feature/real');
  });

  it('descriptor projectPath fallback is used as recorded (no walk)', async () => {
    const resolver = new SessionGitResolver();
    const parsed = { sessionId: 's', agentName: 'claude', metadata: {}, messages: [{ type: 'user', timestamp: '2026-06-08T10:00:00Z' }] } as never;
    const raw = synthesizeRawSession('claude', { ...descriptor, projectPath: join(repo, 'src') }, parsed, resolver);
    expect(raw.startEvent!.data.workingDirectory).toBe(join(repo, 'src'));
  });
});
