import { describe, it, expect, vi } from 'vitest';
import { enrichSessionEvidence, type EvidenceDeps } from '../evidence-enricher.js';
import type { RawSessionData } from '../../data-loader.js';
import type { CopilotEvent, CopilotWorkspaceManifest } from '../../../../../agents/plugins/copilot-cli/copilot-cli-event-types.js';

function raw(over: Partial<{ agentName: string; file: string }> = {}): RawSessionData {
  return {
    sessionId: 's1',
    startEvent: { agentName: over.agentName ?? 'copilot-cli', data: { workingDirectory: '/repo' } },
    deltas: [],
    agentSessionFile: over.file ?? '/state/s1/events.jsonl',
  } as unknown as RawSessionData;
}

function deps(over: Partial<EvidenceDeps> = {}): EvidenceDeps {
  return {
    readEvents: () => [{ type: 'user.message', data: { content: 'fix AU-5' } }] as CopilotEvent[],
    readManifest: () => null,
    detectBranch: async () => undefined,
    detectRepo: async () => undefined,
    fileSize: () => undefined,
    ...over,
  };
}

const manifest = (over: Partial<CopilotWorkspaceManifest> = {}): CopilotWorkspaceManifest => ({ id: 's1', ...over });

describe('enrichSessionEvidence', () => {
  it('uses the manifest branch and repository when events carry no branch', async () => {
    const [s] = await enrichSessionEvidence([raw()], deps({ readManifest: () => manifest({ branch: 'feature/AU-5', repository: 'o/r' }) }));

    expect(s.evidence?.promptMentions).toEqual(['AU-5']);
    expect(s.evidence?.primaryBranch).toBe('feature/AU-5');
    expect(s.evidence?.branches).toEqual(['feature/AU-5']);
    expect(s.evidence?.repository).toBe('o/r');
  });

  it('prefers the per-turn branch over the manifest', async () => {
    const readEvents = () => [
      { type: 'session.start', data: { context: { branch: 'from-events' } } },
      { type: 'user.message', data: { content: 'x' } },
    ] as CopilotEvent[];
    const [s] = await enrichSessionEvidence([raw()], deps({ readEvents, readManifest: () => manifest({ branch: 'from-manifest' }) }));

    expect(s.evidence?.primaryBranch).toBe('from-events');
  });

  it('falls back to git in the git root, and to the remote repository', async () => {
    const detectBranch = vi.fn(async () => 'git-branch');
    const detectRepo = vi.fn(async () => 'o/from-git');
    const [s] = await enrichSessionEvidence([raw()], deps({ readManifest: () => manifest({ gitRoot: '/git/root', cwd: '/cwd' }), detectBranch, detectRepo }));

    expect(detectBranch).toHaveBeenCalledWith('/git/root');
    expect(s.evidence?.primaryBranch).toBe('git-branch');
    expect(s.evidence?.repository).toBe('o/from-git');
  });

  it('does not throw and sets no branch when git throws', async () => {
    const failing = async (): Promise<string | undefined> => { throw new Error('git boom'); };
    const [s] = await enrichSessionEvidence([raw()], deps({ detectBranch: failing, detectRepo: failing }));

    expect(s.evidence).toBeDefined();
    expect(s.evidence?.primaryBranch).toBeUndefined();
    expect(s.evidence?.branches).toEqual([]);
  });

  it('gives up on a hanging git probe', async () => {
    vi.useFakeTimers();
    try {
      const hang = () => new Promise<string | undefined>(() => undefined);
      const pending = enrichSessionEvidence([raw()], deps({ detectBranch: hang, detectRepo: hang }));
      await vi.advanceTimersByTimeAsync(5000);
      const [s] = await pending;
      expect(s.evidence?.primaryBranch).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the session without evidence when reading fails', async () => {
    const readEvents = () => { throw new Error('unreadable'); };
    const [s] = await enrichSessionEvidence([raw()], deps({ readEvents }));
    expect(s.evidence).toBeUndefined();
  });

  it('leaves non-copilot sessions and non-events.jsonl files untouched', async () => {
    const readEvents = vi.fn(() => []);
    const sessions = await enrichSessionEvidence(
      [raw({ agentName: 'claude' }), raw({ file: '/state/s1/other.log' })],
      deps({ readEvents })
    );

    expect(sessions.every((s) => s.evidence === undefined)).toBe(true);
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('carries the session name only when the user named the session', async () => {
    const [named] = await enrichSessionEvidence([raw()], deps({ readManifest: () => manifest({ name: 'My name', userNamed: true }) }));
    const [auto] = await enrichSessionEvidence([raw()], deps({ readManifest: () => manifest({ name: 'Auto title', userNamed: false }) }));

    expect(named.evidence?.sessionName).toBe('My name');
    expect(auto.evidence?.sessionName).toBeUndefined();
  });

  it('probes git once per directory across sessions', async () => {
    const detectBranch = vi.fn(async () => 'main');
    const detectRepo = vi.fn(async () => 'o/r');
    const a = raw();
    const b = raw();
    await enrichSessionEvidence([a, b], deps({ detectBranch, detectRepo }));
    expect(detectBranch).toHaveBeenCalledTimes(1);
    expect(detectRepo).toHaveBeenCalledTimes(1);
    expect(b.evidence?.primaryBranch).toBe('main');
  });

  it('skips transcripts above the size cap', async () => {
    const readEvents = vi.fn(() => []);
    const [s] = await enrichSessionEvidence([raw()], deps({ readEvents, fileSize: () => 60 * 1024 * 1024 }));
    expect(readEvents).not.toHaveBeenCalled();
    expect(s.evidence).toBeUndefined();
  });

  it('drops a manifest repository that is not owner/repo shaped', async () => {
    const [s] = await enrichSessionEvidence([raw()], deps({ readManifest: () => manifest({ repository: 'https://u:tok@host/x y' }) }));
    expect(s.evidence?.repository).toBeUndefined();
  });
});
