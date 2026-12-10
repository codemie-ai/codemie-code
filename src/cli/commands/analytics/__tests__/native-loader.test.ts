/**
 * Native session discovery + synthesis unit tests (dependency-injected — no fs/registry).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { synthesizeRawSession, loadNativeSessions, transcriptPathKey, type NativeLoaderDeps } from '../native-loader.js';
import type { RawSessionData } from '../data-loader.js';
import { enrichCosts } from '../cost/cost-enricher.js';
import { AgentRegistry } from '../../../../agents/registry.js';

// Module-level mock (must live at file top level, not inside a describe block, so Vitest's
// hoisting transform actually lifts it above the static `native-loader.js` import above).
// Only redirects the 'sessions' subpath used by buildOwnershipIndex(); everything else
// (getCodemieHome, etc.) falls through to the real implementation.
const mockSessionsDir = join(tmpdir(), `codemie-native-loader-ownership-test-${process.pid}`);

vi.mock('../../../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/paths.js')>();
  return {
    ...actual,
    getCodemiePath: (...segments: string[]) =>
      segments[0] === 'sessions' ? mockSessionsDir : actual.getCodemiePath(...segments),
  };
});

const parsed = {
  sessionId: 'sx',
  agentName: 'claude',
  metadata: {},
  messages: [
    { type: 'user', timestamp: '2026-06-08T10:00:00Z', cwd: '/repo/app', gitBranch: 'main' },
    { type: 'assistant', timestamp: '2026-06-08T10:01:00Z', cwd: '/repo/app', gitBranch: 'main', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
    { type: 'assistant', timestamp: '2026-06-08T10:05:00Z', cwd: '/repo/app', gitBranch: 'feat/x', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
  ],
  metrics: {
    tools: { Read: 2, Edit: 1 },
    toolStatus: { Read: { success: 2, failure: 0 } },
    fileOperations: [{ type: 'edit', path: 'a.ts', linesAdded: 5 }],
  },
} as never;

const descriptor = {
  sessionId: 'sx',
  filePath: '/logs/sx.jsonl',
  projectPath: '/decoded/hint',
  createdAt: 1000,
  updatedAt: 2000,
  agentName: 'claude',
};

describe('synthesizeRawSession', () => {
  it('maps a parsed native session into RawSessionData', () => {
    const raw = synthesizeRawSession('claude', descriptor, parsed);
    expect(raw.sessionId).toBe('sx');
    expect(raw.agentSessionFile).toBe('/logs/sx.jsonl'); // lets the enricher price it
    // real cwd from messages wins over the lossy decoded descriptor hint
    expect(raw.startEvent!.data.workingDirectory).toBe('/repo/app');
    expect(raw.startEvent!.agentName).toBe('claude');
    expect(raw.startEvent!.data.provider).toBe('native');
    // turns = assistant messages; aggregator derives totalTurns from deltas.length
    expect(raw.deltas).toHaveLength(2);
    expect(raw.endEvent!.data.totalTurns).toBe(2);
    // all metrics carried on the first delta
    expect(raw.deltas[0].tools).toEqual({ Read: 2, Edit: 1 });
    expect(raw.deltas[0].models).toEqual(['claude-sonnet-4-6', 'claude-sonnet-4-6']);
    expect(raw.deltas[0].fileOperations).toEqual([{ type: 'edit', path: 'a.ts', linesAdded: 5 }]);
    // modal branch (main x2 vs feat/x x1)
    expect(raw.deltas[0].gitBranch).toBe('main');
    // timestamps from messages
    expect(raw.startEvent!.data.startTime).toBe(Date.parse('2026-06-08T10:00:00Z'));
    expect(raw.endEvent!.data.endTime).toBe(Date.parse('2026-06-08T10:05:00Z'));
  });

  it('carries named invocations (skill/agent/command) from parsed.metrics onto the first delta', () => {
    const withNames = {
      ...parsed,
      metrics: {
        ...parsed.metrics,
        skillInvocations: { 'codemie:msgraph': 2 },
        agentInvocations: { Explore: 1 },
        commandInvocations: { analytics: 3 },
      },
    } as never;
    const raw = synthesizeRawSession('claude', descriptor, withNames);
    expect(raw.deltas[0].skillInvocations).toEqual({ 'codemie:msgraph': 2 });
    expect(raw.deltas[0].agentInvocations).toEqual({ Explore: 1 });
    expect(raw.deltas[0].commandInvocations).toEqual({ analytics: 3 });
  });

  it('omits named-invocation fields when parsed.metrics has none', () => {
    const raw = synthesizeRawSession('claude', descriptor, parsed);
    expect(raw.deltas[0].skillInvocations).toBeUndefined();
    expect(raw.deltas[0].agentInvocations).toBeUndefined();
    expect(raw.deltas[0].commandInvocations).toBeUndefined();
  });

  it('falls back to descriptor when messages lack cwd/timestamps', () => {
    const bare = { sessionId: 'b', agentName: 'claude', metadata: {}, messages: [], metrics: {} } as never;
    const raw = synthesizeRawSession('claude', { ...descriptor, sessionId: 'b' }, bare);
    expect(raw.startEvent!.data.workingDirectory).toBe('/decoded/hint');
    expect(raw.startEvent!.data.startTime).toBe(1000); // descriptor.createdAt
    expect(raw.deltas).toHaveLength(1); // turns floored at 1
  });
});

describe('synthesizeRawSession — opening prompt (native session-title source)', () => {
  function parsedWith(messages: unknown[]): never {
    return { sessionId: 'op', agentName: 'claude', metadata: {}, messages, metrics: { tools: {} } } as never;
  }
  const desc = { ...descriptor, sessionId: 'op' };
  const assistant = { type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } };

  it('captures the first string-content user message as the opening prompt', () => {
    const raw = synthesizeRawSession('claude', desc, parsedWith([
      { type: 'user', message: { role: 'user', content: 'add a dark mode toggle' } },
      assistant,
    ]));
    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'add a dark mode toggle' }]);
  });

  it('captures the first text block from an array-content user message', () => {
    const raw = synthesizeRawSession('claude', desc, parsedWith([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fix the failing build' }] } },
      assistant,
    ]));
    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'fix the failing build' }]);
  });

  it('skips a tool_result user message and uses the next real user prompt', () => {
    const raw = synthesizeRawSession('claude', desc, parsedWith([
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'cmd output' }] } },
      assistant,
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'now refactor the enricher' }] } },
    ]));
    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'now refactor the enricher' }]);
  });

  it('omits userPrompts when there is no user text (assistant-only / empty messages)', () => {
    const raw = synthesizeRawSession('claude', desc, parsedWith([assistant]));
    expect(raw.deltas[0].userPrompts).toBeUndefined();
  });
});

describe('transcriptPathKey', () => {
  it('gives the same key on win32 for one file recorded with a different drive, folder case or separators', () => {
    const recorded = 'c:/Users/Dev/.claude/projects/c--Users-Dev-repo/96972b5c.jsonl';
    const discovered = 'C:\\Users\\dev\\.claude\\projects\\C--Users-Dev-repo\\96972b5c.jsonl';

    expect(transcriptPathKey(recorded, 'win32')).toBe(transcriptPathKey(discovered, 'win32'));
  });

  it('keeps paths case-sensitive on other platforms', () => {
    expect(transcriptPathKey('/tmp/does-not-exist/A.jsonl', 'linux')).not.toBe(
      transcriptPathKey('/tmp/does-not-exist/a.jsonl', 'linux')
    );
  });
});

describe('loadNativeSessions', () => {
  it('skips logs already tracked by CodeMie and synthesizes the rest', async () => {
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set(['/logs/tracked.jsonl']),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'tracked', filePath: '/logs/tracked.jsonl', createdAt: 1, agentName: 'claude' } },
        { agentName: 'claude', descriptor: { sessionId: 'fresh', filePath: '/logs/fresh.jsonl', createdAt: 2, agentName: 'claude' } },
      ],
      parse: async (_agent, filePath, sessionId) =>
        ({
          sessionId,
          agentName: 'claude',
          metadata: {},
          messages: [{ type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } }],
          metrics: { tools: {} },
        }) as never,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
    const out = await loadNativeSessions(undefined, deps);
    expect(out.map((s) => s.sessionId)).toEqual(['fresh']); // tracked one deduped out
    expect(out[0].agentSessionFile).toBe('/logs/fresh.jsonl');
  });

  it('on win32, dedups a tracked transcript recorded in a different case instead of adding it as native-external', async () => {
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set([transcriptPathKey('c:\\p\\c--repo\\s.jsonl', 'win32')]),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 's', filePath: 'C:\\p\\C--repo\\s.jsonl', createdAt: 1, agentName: 'claude' } },
      ],
      parse: async () => {
        throw new Error('a tracked transcript must not be parsed again');
      },
      realPath: (p) => transcriptPathKey(p, 'win32'),
      hasOwnershipMarker: () => false,
    };

    expect(await loadNativeSessions(undefined, deps)).toEqual([]);
  });

  it('drops sessions whose log fails to parse', async () => {
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set(),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'bad', filePath: '/logs/bad.jsonl', createdAt: 1, agentName: 'claude' } },
      ],
      parse: async () => null,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
    expect(await loadNativeSessions(undefined, deps)).toEqual([]);
  });

  it('reuses one growing transcript capture for discovery and cost enrichment', async () => {
    let parseCalls = 0;
    const parse = async () => {
      parseCalls += 1;
      const inputTokens = parseCalls === 1 ? 1_000_000 : 2_000_000;
      return ({
        sessionId: 'growing', agentName: 'claude', metadata: {}, metrics: { tools: {} },
        messages: [{
          type: 'assistant', timestamp: '2026-06-08T10:00:00Z', requestId: `r-${parseCalls}`,
          message: { id: `m-${parseCalls}`, role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: inputTokens, output_tokens: 0 } },
        }],
      }) as never;
    };
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set(),
      discover: async () => [{ agentName: 'claude', descriptor: { sessionId: 'growing', filePath: '/logs/growing.jsonl', createdAt: 1, agentName: 'claude' } }],
      parse,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    const sessions = await loadNativeSessions(undefined, deps);
    const { index } = await enrichCosts(sessions, {
      resolveAgentName: () => 'claude',
      loadAgentSessionFile: async () => '/logs/growing.jsonl',
      parseNative: parse,
    });

    expect(parseCalls).toBe(1);
    expect(index.get('growing')?.tokens.input).toBe(1_000_000);
  });
});

describe('loadNativeSessions — sessionId short-circuit', () => {
  it('parses only the descriptor matching filter.sessionId, skipping non-matching non-Pi descriptors', async () => {
    const parse = vi.fn(async (_agent: string, _filePath: string, sessionId: string) =>
      ({ sessionId, agentName: 'claude', metadata: {}, messages: [], metrics: { tools: {} } }) as never
    );
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'target', filePath: '/logs/target.jsonl', createdAt: 1, agentName: 'claude' } },
        { agentName: 'codex', descriptor: { sessionId: 'other-codex', filePath: '/logs/other.jsonl', createdAt: 1, agentName: 'codex' } },
      ],
      parse,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    const results = await loadNativeSessions({ sessionId: 'target' }, deps);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledWith('claude', '/logs/target.jsonl', 'target');
    expect(results).toHaveLength(1);
  });

  it('never parses an unrelated Pi descriptor when the requested session is not Pi-family (CR-002: Pi volume must not OOM a Claude/Codex session report)', async () => {
    const parse = vi.fn(async (_agent: string, _filePath: string, sessionId: string) =>
      ({ sessionId, agentName: 'claude', metadata: {}, messages: [], metrics: { tools: {} } }) as never
    );
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'target', filePath: '/logs/target.jsonl', createdAt: 1, agentName: 'claude' } },
        { agentName: 'pi', descriptor: { sessionId: 'other-pi', filePath: '/logs/other-pi.jsonl', createdAt: 1, agentName: 'pi' } },
      ],
      parse,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    const results = await loadNativeSessions({ sessionId: 'target' }, deps);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledWith('claude', '/logs/target.jsonl', 'target');
    expect(results.map((s) => s.sessionId)).toEqual(['target']);
  });

  it('returns an empty array and calls parse zero times when no descriptor matches filter.sessionId', async () => {
    const parse = vi.fn(async () => null);
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'unrelated', filePath: '/logs/unrelated.jsonl', createdAt: 1, agentName: 'claude' } },
      ],
      parse,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    const results = await loadNativeSessions({ sessionId: 'nonexistent' }, deps);

    expect(parse).not.toHaveBeenCalled();
    expect(results).toEqual([]);
  });

  it('parses every discovered descriptor when filter.sessionId is absent (no regression)', async () => {
    const parse = vi.fn(async (_agent: string, _filePath: string, sessionId: string) =>
      ({ sessionId, agentName: 'claude', metadata: {}, messages: [], metrics: { tools: {} } }) as never
    );
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        { agentName: 'claude', descriptor: { sessionId: 'a', filePath: '/logs/a.jsonl', createdAt: 1, agentName: 'claude' } },
        { agentName: 'claude', descriptor: { sessionId: 'b', filePath: '/logs/b.jsonl', createdAt: 1, agentName: 'claude' } },
      ],
      parse,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    await loadNativeSessions(undefined, deps);

    expect(parse).toHaveBeenCalledTimes(2);
  });
});

describe('loadNativeSessions — windowDays', () => {
  it('passes 3650 (effectively all time) to discover when filter has no fromDate, even when sessionId is set (CR-003: a sessionId-scoped request must still be able to discover a session older than any adapter default — the memory fix is the scoped parse short-circuit, not a narrower discovery window)', async () => {
    const discover = vi.fn(async () => []);
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover,
      parse: async () => null,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    await loadNativeSessions({ sessionId: 'target' }, deps);

    expect(discover).toHaveBeenCalledWith(3650);
  });

  it('passes 3650 to discover for a broad (no filter) listing, preserving the pre-existing "effectively all history" default for unscoped analytics reports', async () => {
    const discover = vi.fn(async () => []);
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover,
      parse: async () => null,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };

    await loadNativeSessions(undefined, deps);

    expect(discover).toHaveBeenCalledWith(3650);
  });

  it('still derives a day count from filter.fromDate when it is set', async () => {
    const discover = vi.fn(async () => []);
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover,
      parse: async () => null,
      realPath: (p) => p,
      hasOwnershipMarker: () => true,
    };
    const fromDate = new Date(Date.now() - 5 * 86_400_000);

    await loadNativeSessions({ fromDate }, deps);

    const calledWith = discover.mock.calls[0]?.[0] as number;
    expect(calledWith).toBeGreaterThanOrEqual(5);
    expect(calledWith).toBeLessThanOrEqual(7);
  });
});

describe('synthesizeRawSession — descendant activity envelope', () => {
  it('extends the root end time to descendant activity after the root finishes', () => {
    const raw = synthesizeRawSession('claude', descriptor, {
      ...parsed,
      messages: [
        { type: 'user', timestamp: '2026-06-08T10:00:00Z', message: { role: 'user', content: 'start' } },
        { type: 'assistant', timestamp: '2026-06-08T10:02:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
      ],
      subagents: [{
        agentId: 'late', filePath: '/logs/subagents/agent-late.jsonl',
        messages: [{ type: 'assistant', timestamp: '2026-06-08T10:10:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } }],
      }],
    } as never);

    expect(raw.endEvent?.data.endTime).toBe(Date.parse('2026-06-08T10:10:00Z'));
    expect(raw.endEvent?.data.duration).toBe(10 * 60_000);
  });

  it('uses one timestamp envelope for parallel descendants instead of summing durations', () => {
    const raw = synthesizeRawSession('claude', descriptor, {
      ...parsed,
      messages: [{ type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } }],
      subagents: [
        { agentId: 'a', filePath: '/logs/a.jsonl', messages: [
          { timestamp: '2026-06-08T10:01:00Z' }, { timestamp: '2026-06-08T10:06:00Z' },
        ] },
        { agentId: 'b', filePath: '/logs/b.jsonl', messages: [
          { timestamp: '2026-06-08T10:02:00Z' }, { timestamp: '2026-06-08T10:07:00Z' },
        ] },
      ],
    } as never);

    expect(raw.endEvent?.data.duration).toBe(7 * 60_000);
  });

  it('falls back to descriptor bounds for an empty family capture', () => {
    const raw = synthesizeRawSession('claude', { ...descriptor, createdAt: 1000, updatedAt: 2500 }, {
      sessionId: 'empty', agentName: 'claude', metadata: {}, messages: [], metrics: { tools: {} }, subagents: [],
    } as never);

    expect(raw.startEvent?.data.startTime).toBe(1000);
    expect(raw.endEvent?.data.endTime).toBe(2500);
  });
});

describe('synthesizeRawSession — /clear sentinel in post-/clear file', () => {
  const desc = { ...descriptor, sessionId: 'clr', filePath: '/logs/clr.jsonl' };
  const assistant = { type: 'assistant', timestamp: '2026-01-01T10:01:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } };
  const clearSentinel = { type: 'user', timestamp: '2026-01-01T10:00:00Z', message: { role: 'user', content: '<command-name>/clear</command-name>' } };

  it('strips the /clear sentinel so it does not appear as the opening prompt', () => {
    const p = {
      sessionId: 'clr', agentName: 'claude', metadata: {},
      metrics: { tools: {} },
      messages: [
        clearSentinel,
        { type: 'user', timestamp: '2026-01-01T10:01:00Z', message: { role: 'user', content: 'actual prompt' } },
        assistant,
      ],
    } as never;
    const raw = synthesizeRawSession('claude', desc, p);
    expect(raw.sessionId).toBe('clr');
    expect(raw.deltas[0].userPrompts?.[0].text).toBe('actual prompt');
  });
});

describe('loadNativeSessions — external session labeling', () => {
  const baseDescriptor = {
    sessionId: 'ext-1',
    filePath: '/logs/ext-1.jsonl',
    createdAt: 1000,
    updatedAt: 2000,
    agentName: 'claude',
  };
  const parsedSession = {
    sessionId: 'ext-1',
    agentName: 'claude',
    metadata: {},
    messages: [
      { type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
    ],
    metrics: { tools: {} },
  } as never;

  function makeDeps(hasMarker: boolean): NativeLoaderDeps {
    return {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [{ agentName: 'claude', descriptor: baseDescriptor }],
      parse: async () => parsedSession,
      realPath: (p) => p,
      hasOwnershipMarker: () => hasMarker,
    };
  }

  it('sets provider native-external when marker absent', async () => {
    const results = await loadNativeSessions(undefined, makeDeps(false));
    expect(results).toHaveLength(1);
    expect(results[0].startEvent!.data.provider).toBe('native-external');
  });

  it('keeps provider native when marker present', async () => {
    const results = await loadNativeSessions(undefined, makeDeps(true));
    expect(results).toHaveLength(1);
    expect(results[0].startEvent!.data.provider).toBe('native');
  });
});

/**
 * The ownership gate stops analytics silently counting UNMANAGED runs of an agent CodeMie
 * CAN manage (EPMCDME-13367). Copilot CLI used to be analytics-only and was exempt from
 * that gate; now it is a managed CodeMie agent, so unowned native Copilot sessions follow
 * the same native-external classification as other managed agents.
 */
describe('loadNativeSessions — ownership gate for managed Copilot CLI', () => {
  const copilotParsed = {
    sessionId: 'cp1',
    agentName: 'GitHub Copilot CLI',
    metadata: { projectPath: '/repo/app', branch: 'main' },
    messages: [{ model: 'gpt-5.4', usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400 } }],
    metrics: { tools: { view: 2 }, toolStatus: { view: { success: 2, failure: 0 } }, fileOperations: [] },
  } as never;

  const claudeParsed = {
    sessionId: 'cl1',
    agentName: 'claude',
    metadata: {},
    messages: [
      { type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
    ],
    metrics: { tools: {} },
  } as never;

  /** Deps with NO ownership marker — an unmanaged/native run of a CodeMie-manageable agent. */
  function unownedDeps(agentName: string, sessionId: string, parsedSession: unknown): NativeLoaderDeps {
    return {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        {
          agentName,
          descriptor: {
            sessionId,
            filePath: `/logs/${sessionId}.jsonl`,
            projectPath: '/repo/app',
            createdAt: 1000,
            updatedAt: 2000,
            agentName,
          },
        },
      ],
      parse: async () => parsedSession as never,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
  }

  it('tags an unowned copilot-cli session native-external now that Copilot is managed', async () => {
    const results = await loadNativeSessions(undefined, unownedDeps('copilot-cli', 'cp1', copilotParsed));

    expect(results).toHaveLength(1);
    expect(results[0].startEvent!.data.provider).toBe('native-external');
  });

  it('does not apply the analytics-only native-unmanaged exemption to copilot-cli', async () => {
    const results = await loadNativeSessions(undefined, unownedDeps('copilot-cli', 'cp1', copilotParsed));

    expect(results[0].startEvent!.data.provider).not.toBe('native-unmanaged');
  });

  it('still tags an unowned claude session as native-external', async () => {
    const results = await loadNativeSessions(undefined, unownedDeps('claude', 'cl1', claudeParsed));

    expect(results).toHaveLength(1);
    expect(results[0].startEvent!.data.provider).toBe('native-external');
  });
});

describe('realNativeDeps.discover — agy', () => {
  it('discovers native agy conversations, but not agy-acp, which shares the same transcripts', async () => {
    const { realNativeDeps } = await import('../native-loader.js');
    const descriptor = { sessionId: 'conv-1', filePath: '/brain/conv-1/transcript_full.jsonl', createdAt: 1000, agentName: 'agy' };
    const discoverSessions = vi.fn(async () => [descriptor]);
    const spy = vi
      .spyOn(AgentRegistry, 'getAgent')
      .mockImplementation((name: string) => (name === 'agy' ? ({ getSessionAdapter: () => ({ discoverSessions }) } as never) : undefined));

    try {
      const found = await realNativeDeps.discover(30);

      expect(found).toEqual([{ agentName: 'agy', descriptor }]);
      expect(spy).not.toHaveBeenCalledWith('agy-acp');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('realNativeDeps.parse — copilot-desktop', () => {
  it('parses a copilot-desktop session with the copilot-cli session adapter', async () => {
    const { AgentRegistry } = await import('../../../../agents/registry.js');
    const { realNativeDeps } = await import('../native-loader.js');
    const parseSessionFile = vi.fn(async () => ({ sessionId: 'd1' }));
    const spy = vi.spyOn(AgentRegistry, 'getAgent').mockReturnValue({ getSessionAdapter: () => ({ parseSessionFile }) } as never);

    try {
      const parsed = await realNativeDeps.parse('copilot-desktop', '/logs/d1/events.jsonl', 'd1');

      expect(spy).toHaveBeenCalledWith('copilot-cli');
      expect(parseSessionFile).toHaveBeenCalledWith('/logs/d1/events.jsonl', 'd1');
      expect(parsed).toEqual({ sessionId: 'd1' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('realNativeDeps.hasOwnershipMarker — ownership index excludes external-resume records (EPMCDME-12992)', () => {
  const ownedTranscript = join(mockSessionsDir, 'owned.jsonl');
  const externalTranscript = join(mockSessionsDir, 'external.jsonl');

  beforeEach(() => {
    vi.resetModules();
    rmSync(mockSessionsDir, { recursive: true, force: true });
    mkdirSync(mockSessionsDir, { recursive: true });
    // Plain transcripts with no in-band marker — so a `false` result only comes from the
    // ownership index correctly excluding the record, not from the legacy 4KB-scan fallback
    // hitting a missing file.
    writeFileSync(ownedTranscript, '{"type":"user"}\n');
    writeFileSync(externalTranscript, '{"type":"user"}\n');
  });

  afterEach(() => {
    rmSync(mockSessionsDir, { recursive: true, force: true });
  });

  it('adopts the transcript of a normal CodeMie session (origin unset)', async () => {
    writeFileSync(
      join(mockSessionsDir, 'codemie-session-1.json'),
      JSON.stringify({ correlation: { agentSessionFile: ownedTranscript } })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(true);
  });

  it('does NOT adopt the transcript of a session flagged origin=external-resume', async () => {
    writeFileSync(
      join(mockSessionsDir, 'codemie-session-2.json'),
      JSON.stringify({
        origin: 'external-resume',
        correlation: { agentSessionFile: externalTranscript },
      })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.hasOwnershipMarker(externalTranscript)).toBe(false);
  });

  it('adopts a transcript named by a sidecar of either naming scheme', async () => {
    writeFileSync(
      join(mockSessionsDir, '1a2b3c4d-codemie-session-3-codemie-marker.json'),
      JSON.stringify({ transcriptPath: ownedTranscript, codemieSessionId: 'codemie-session-3', codemieAgent: 'claude' })
    );
    writeFileSync(
      join(mockSessionsDir, 'external-codemie-marker.json'),
      JSON.stringify({ transcriptPath: externalTranscript, codemieSessionId: 'codemie-session-4', codemieAgent: 'claude' })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(true);
    expect(realNativeDeps.hasOwnershipMarker(externalTranscript)).toBe(true);
  });

  it('tracks and owns the switched transcript of a record whose agentSessionFile no longer exists', async () => {
    writeFileSync(
      join(mockSessionsDir, 'codemie-session-3.json'),
      JSON.stringify({
        correlation: { agentSessionFile: join(mockSessionsDir, 'moved-away.jsonl') },
        runtimeCheckpoint: { transcriptPath: ownedTranscript },
      })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.trackedLogPaths().has(realNativeDeps.realPath(ownedTranscript))).toBe(true);
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(true);
  });

  it('tracks and owns both transcripts of a record whose agentSessionFile and switched transcript both exist', async () => {
    writeFileSync(
      join(mockSessionsDir, 'codemie-session-4.json'),
      JSON.stringify({
        correlation: { agentSessionFile: ownedTranscript },
        runtimeCheckpoint: { transcriptPath: externalTranscript },
      })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    const tracked = realNativeDeps.trackedLogPaths();
    expect(tracked.has(realNativeDeps.realPath(ownedTranscript))).toBe(true);
    expect(tracked.has(realNativeDeps.realPath(externalTranscript))).toBe(true);
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(true);
    expect(realNativeDeps.hasOwnershipMarker(externalTranscript)).toBe(true);
  });

  it('adopts a transcript from an earlier version by its in-band codemie_session_start line, with no sidecar', async () => {
    const legacyTranscript = join(mockSessionsDir, 'legacy.jsonl');
    writeFileSync(
      legacyTranscript,
      '{"type":"user"}\n{"type":"codemie_session_start","uuid":"u1","codemie_session_id":"cm-old","codemie_agent":"claude"}\n'
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.hasOwnershipMarker(legacyTranscript)).toBe(true);
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(false);
  });

  it('tracks only the string transcript paths of a record with a malformed one', async () => {
    writeFileSync(
      join(mockSessionsDir, 'codemie-session-5.json'),
      JSON.stringify({
        correlation: { agentSessionFile: 42 },
        runtimeCheckpoint: { transcriptPath: ownedTranscript },
      })
    );

    const { realNativeDeps } = await import('../native-loader.js');
    expect([...realNativeDeps.trackedLogPaths()]).toEqual([realNativeDeps.realPath(ownedTranscript)]);
    expect(realNativeDeps.hasOwnershipMarker(ownedTranscript)).toBe(true);
  });
});

describe('synthesizeCodexRawSession', () => {
  it('derives turns from task_complete and carries codex metrics', () => {
    const desc = { sessionId: 'cx', filePath: '/rollout.jsonl', createdAt: 1000, updatedAt: 2000, agentName: 'codex' };
    const p = {
      sessionId: 'cx',
      agentName: 'codex',
      metadata: { projectPath: '/repo', branch: 'main', model: 'gpt-5.4' },
      messages: [
        { timestamp: '2026-06-08T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'fix the bug' } },
        { timestamp: '2026-06-08T10:00:30Z', type: 'event_msg', payload: { type: 'task_complete' } },
        { timestamp: '2026-06-08T10:01:00Z', type: 'event_msg', payload: { type: 'task_complete' } },
      ],
      metrics: {
        tools: { exec_command: 2 },
        toolStatus: { exec_command: { success: 2, failure: 0 } },
        skillInvocations: { brainstorming: 1 },
      },
    } as never;
    const raw = synthesizeRawSession('codex', desc, p);
    expect(raw.deltas).toHaveLength(2);
    expect(raw.deltas[0].userPrompts?.[0].text).toBe('fix the bug');
    expect(raw.deltas[0].skillInvocations).toEqual({ brainstorming: 1 });
    expect(raw.agentSessionFile).toBe('/rollout.jsonl');
  });

  it('routes codemie-codex through the codex synthesizer', () => {
    const desc = { sessionId: 'cmx', filePath: '/rollout.jsonl', createdAt: 1000, updatedAt: 2000, agentName: 'codemie-codex' };
    const p = {
      sessionId: 'cmx',
      agentName: 'codemie-codex',
      metadata: { projectPath: '/repo' },
      messages: [{ timestamp: '2026-06-08T10:00:00Z', type: 'event_msg', payload: { type: 'task_complete' } }],
      metrics: { skillInvocations: { qa: 1 } },
    } as never;
    const raw = synthesizeRawSession('codemie-codex', desc, p);
    expect(raw.startEvent.agentName).toBe('codemie-codex');
    expect(raw.deltas[0].skillInvocations).toEqual({ qa: 1 });
  });
});

describe('synthesizeRawSession — agy', () => {
  const desc = { sessionId: 'conv-1', filePath: '/brain/conv-1/transcript_full.jsonl', createdAt: 1000, updatedAt: 2000, agentName: 'agy' };

  function agySession(messages: unknown[]): never {
    return { sessionId: 'conv-1', agentName: 'Antigravity CLI', agentSessionId: 'conv-1', messages, metrics: { tools: {} } } as never;
  }

  it('counts a turn per prompt, names the reply models once each, and titles the session by its first prompt', () => {
    const raw = synthesizeRawSession('agy', desc, agySession([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nadd tests\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:05Z', model: 'gw-a' },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:06Z' },
      { step_index: 3, type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', content: '<USER_REQUEST>thanks</USER_REQUEST>' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:05:02Z', model: 'gw-a' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:05:04Z', model: 'gw-b' },
    ]));

    expect(raw.deltas).toHaveLength(2);
    expect(raw.deltas[0].models).toEqual(['gw-a', 'gw-b']);
    expect(raw.deltas[0].userPrompts).toEqual([{ count: 1, text: 'add tests' }]);
    expect(raw.startEvent.timestamp).toBe(Date.parse('2026-12-01T10:00:00Z'));
    expect(raw.endEvent?.timestamp).toBe(Date.parse('2026-12-01T10:05:04Z'));
  });

  it('falls back to one untitled turn and the descriptor times for a transcript without prompts or times', () => {
    const raw = synthesizeRawSession('agy', desc, agySession([{ step_index: 0, type: 'SYSTEM_MESSAGE' }]));

    expect(raw.deltas).toHaveLength(1);
    expect(raw.deltas[0].models).toEqual([]);
    expect(raw.deltas[0].userPrompts).toBeUndefined();
    expect(raw.startEvent.timestamp).toBe(1000);
    expect(raw.endEvent?.timestamp).toBe(2000);
  });
});

describe('loadNativeSessions — gemini ownership gate', () => {
  const geminiParsed = {
    sessionId: 'gm1',
    agentName: 'Gemini CLI',
    metadata: {},
    messages: [],
    metrics: { tools: { view: 1 }, toolStatus: {}, fileOperations: [] },
  } as never;

  function geminiDeps(filePath: string, parsedSession: unknown): NativeLoaderDeps {
    return {
      trackedLogPaths: () => new Set<string>(),
      discover: async () => [
        {
          agentName: 'gemini',
          descriptor: {
            sessionId: 'gm1',
            filePath,
            projectPath: undefined,
            createdAt: 1000,
            updatedAt: 2000,
            agentName: 'gemini',
          },
        },
      ],
      parse: async () => parsedSession as never,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
  }

  it('synthesizes a native gemini session into RawSessionData', async () => {
    const results = await loadNativeSessions(undefined, geminiDeps('/tmp/gm1.json', geminiParsed));

    expect(results).toHaveLength(1);
    expect(results[0].sessionId).toBe('gm1');
    expect(results[0].agentSessionFile).toBe('/tmp/gm1.json');
  });

  it('tags an unowned gemini session native-external (gemini is a managed agent)', async () => {
    const results = await loadNativeSessions(undefined, geminiDeps('/tmp/gm1.json', geminiParsed));

    // gemini is not analyticsOnly — unmanaged sessions are native-external, not native-unmanaged
    expect(results[0].startEvent!.data.provider).toBe('native-external');
  });

  it('deduplicates a gemini session already tracked by CodeMie', async () => {
    const trackedPath = '/tmp/gm1.json';
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set([trackedPath]),
      discover: async () => [
        {
          agentName: 'gemini',
          descriptor: {
            sessionId: 'gm1',
            filePath: trackedPath,
            projectPath: undefined,
            createdAt: 1000,
            agentName: 'gemini',
          },
        },
      ],
      parse: async () => geminiParsed as never,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };

    const results = await loadNativeSessions(undefined, deps);

    expect(results).toHaveLength(0);
  });
});

describe('loadNativeSessions codex child dedup', () => {
  it('skips native child rollout files referenced by wait_agent targets', async () => {
    const parentMessages = [
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'wait_agent',
          arguments: '{"targets":["child-uuid"]}',
        },
      },
    ];
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set(),
      discover: async () => ([
        { agentName: 'codex', descriptor: { sessionId: 'parent-uuid', filePath: '/logs/parent.jsonl', createdAt: 1, agentName: 'codex' } },
        { agentName: 'codex', descriptor: { sessionId: 'child-uuid', filePath: '/logs/child.jsonl', createdAt: 2, agentName: 'codex' } },
      ]),
      parse: async (_agent, filePath) =>
        ({
          sessionId: filePath.includes('parent') ? 'parent-uuid' : 'child-uuid',
          agentName: 'codex',
          metadata: {},
          messages: filePath.includes('parent') ? parentMessages : [{ type: 'event_msg', payload: { type: 'task_complete' } }],
          metrics: { tools: {} },
        } as never),
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
    const out = await loadNativeSessions(undefined, deps);
    expect(out.map((s) => s.sessionId)).toEqual(['parent-uuid']);
  });
});

/**
 * Without `--include-external`, a Claude-family log with no ownership marker is tagged
 * `native-external` and then dropped by SessionsSource. The loader must not pay for parsing it.
 */
describe('loadNativeSessions — external sessions not wanted', () => {
  const filter = undefined;
  let parsed: string[];

  const claudeLog = (sessionId: string) =>
    ({
      sessionId,
      agentName: 'claude',
      metadata: {},
      messages: [{ type: 'assistant', timestamp: '2026-06-08T10:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6' } }],
      metrics: { tools: {} },
    }) as never;

  // A has an ownership marker, B has none, C belongs to an analytics-only agent.
  const deps: NativeLoaderDeps = {
    trackedLogPaths: () => new Set<string>(),
    discover: async () => [
      { agentName: 'claude', descriptor: { sessionId: 'A', filePath: '/logs/A.jsonl', createdAt: 1, agentName: 'claude' } },
      { agentName: 'claude', descriptor: { sessionId: 'B', filePath: '/logs/B.jsonl', createdAt: 2, agentName: 'claude' } },
      { agentName: 'reader-only', descriptor: { sessionId: 'C', filePath: '/logs/C.jsonl', createdAt: 3, agentName: 'reader-only' } },
    ],
    parse: async (_agent, _filePath, sessionId) => {
      parsed.push(sessionId);
      return claudeLog(sessionId);
    },
    realPath: (p) => p,
    hasOwnershipMarker: (filePath) => filePath === '/logs/A.jsonl',
  };

  // Codex parent P has no marker; its rollout names child thread K, which has one.
  const codexDeps: NativeLoaderDeps = {
    trackedLogPaths: () => new Set<string>(),
    discover: async () => [
      { agentName: 'codex', descriptor: { sessionId: 'P', filePath: '/logs/P.jsonl', createdAt: 1, agentName: 'codex' } },
      { agentName: 'codex', descriptor: { sessionId: 'K', filePath: '/logs/K.jsonl', createdAt: 2, agentName: 'codex' } },
    ],
    parse: async (_agent, _filePath, sessionId) => {
      parsed.push(sessionId);
      return {
        sessionId,
        agentName: 'codex',
        metadata: {},
        messages:
          sessionId === 'P'
            ? [{ type: 'response_item', payload: { type: 'function_call', name: 'wait_agent', arguments: '{"targets":["K"]}' } }]
            : [{ type: 'event_msg', payload: { type: 'task_complete' } }],
        metrics: { tools: {} },
      } as never;
    },
    realPath: (p) => p,
    hasOwnershipMarker: (filePath) => filePath === '/logs/K.jsonl',
  };

  beforeEach(() => {
    parsed = [];
    // The statically imported registry: the one the statically imported loader calls.
    vi.spyOn(AgentRegistry, 'getAgent').mockImplementation(
      (name: string) => (name === 'reader-only' ? { metadata: { analyticsOnly: true } } : undefined) as never
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not parse a Claude log CodeMie did not start when external sessions are not wanted', async () => {
    const out = await loadNativeSessions(filter, deps, { includeExternal: false });

    expect(parsed).toEqual(['A', 'C']); // B is never opened
    expect(out.map((s) => s.sessionId).sort()).toEqual(['A', 'C']);
  });

  it('still parses everything when external sessions are wanted or the option is omitted', async () => {
    await loadNativeSessions(filter, deps, { includeExternal: true });
    await loadNativeSessions(filter, deps);

    expect(parsed).toEqual(['A', 'B', 'C', 'A', 'B', 'C']);
  });

  // Two Pi transcripts: one CodeMie started (marker), one it did not.
  const piTranscript = (sessionId: string) =>
    ({
      sessionId,
      agentName: 'Pi',
      metadata: { projectPath: '/Users/taylor/projects/garden-planner' },
      messages: [
        { type: 'session', id: 'hdr', parentId: null, timestamp: '2026-11-10T09:00:00.000Z', version: 3, cwd: '/Users/taylor/projects/garden-planner' },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-10T09:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Plan the beds' }], timestamp: Date.parse('2026-11-10T09:00:05.000Z') } },
        { type: 'message', id: 'a1', parentId: null, timestamp: '2026-11-10T09:00:10.000Z', message: { role: 'assistant', content: [], model: 'kimi-k2.7-code', timestamp: Date.parse('2026-11-10T09:00:10.000Z') } },
      ],
    }) as never;
  const piDeps: NativeLoaderDeps = {
    trackedLogPaths: () => new Set<string>(),
    discover: async () => [
      { agentName: 'pi', descriptor: { sessionId: 'pi-owned', filePath: '/logs/pi-owned.jsonl', createdAt: 1, agentName: 'pi' } },
      { agentName: 'pi', descriptor: { sessionId: 'pi-unowned', filePath: '/logs/pi-unowned.jsonl', createdAt: 2, agentName: 'pi' } },
    ],
    parse: async (_agent, _filePath, sessionId) => {
      parsed.push(sessionId);
      return piTranscript(sessionId);
    },
    realPath: (p) => p,
    hasOwnershipMarker: (filePath) => filePath === '/logs/pi-owned.jsonl',
  };

  const idsAndProviders = (out: Awaited<ReturnType<typeof loadNativeSessions>>) =>
    out.map((s) => [s.sessionId, s.startEvent?.data.provider]);

  it('keeps the Codex family pass unchanged when external sessions are not wanted', async () => {
    const out = await loadNativeSessions(filter, codexDeps, { includeExternal: false });
    const outIds = out.map((s) => s.sessionId);

    expect(parsed).toContain('P'); // still parsed: it links K to its parent
    expect(outIds).toEqual(['P']); // P is still returned (tagged native-external); K stays counted inside P
    expect(idsAndProviders(out)).toEqual(idsAndProviders(await loadNativeSessions(filter, codexDeps)));
  });

  it('keeps the Pi family pass unchanged when external sessions are not wanted', async () => {
    const out = await loadNativeSessions(filter, piDeps, { includeExternal: false });

    expect(parsed).toEqual(['pi-owned', 'pi-unowned']); // both parsed, the unowned one too
    expect(idsAndProviders(out)).toEqual([
      ['pi-owned', 'native'],
      ['pi-unowned', 'native-external'],
    ]);
    expect(idsAndProviders(out)).toEqual(idsAndProviders(await loadNativeSessions(filter, piDeps)));
  });
});

/**
 * `--from/--to` runs: SessionsSource drops every session that starts outside the range, so the
 * loader drops them as it reads (`keep`) instead of holding every parsed log until it returns.
 */
describe('loadNativeSessions — --from/--to ranges', () => {
  const at = (iso: string) => Date.parse(iso);
  const claudeLog = (sessionId: string, timestamp: string) =>
    ({
      sessionId,
      agentName: 'claude',
      metadata: {},
      messages: [{ type: 'assistant', timestamp, message: { role: 'assistant', model: 'claude-sonnet-4-6' } }],
      metrics: { tools: {} },
    }) as never;

  it('drops the sessions keep rejects before returning, after they are tagged', async () => {
    const starts: Record<string, string> = {
      before: '2026-11-13T23:59:00Z',
      inside: '2026-11-15T12:00:00Z',
      after: '2026-11-17T00:01:00Z',
    };
    const deps: NativeLoaderDeps = {
      trackedLogPaths: () => new Set<string>(),
      discover: async () =>
        Object.keys(starts).map((sessionId, i) => ({
          agentName: 'claude',
          descriptor: { sessionId, filePath: `/logs/${sessionId}.jsonl`, createdAt: i, agentName: 'claude' },
        })),
      parse: async (_agent, _filePath, sessionId) => claudeLog(sessionId, starts[sessionId]),
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
    const providers: Array<string | undefined> = [];
    const keep = (s: RawSessionData) => {
      providers.push(s.startEvent?.data.provider);
      const start = s.startEvent!.data.startTime;
      return start >= at('2026-11-14T00:00:00Z') && start <= at('2026-11-16T23:59:59.999Z');
    };

    const kept = await loadNativeSessions(undefined, deps, { keep });

    expect(kept.map((s) => s.sessionId)).toEqual(['inside']);
    expect(providers).toEqual(['native-external', 'native-external', 'native-external']);
    expect((await loadNativeSessions(undefined, deps)).map((s) => s.sessionId)).toEqual(['before', 'inside', 'after']);
  });
});

describe('loadNativeSessions — project and branch from the session own git repo (EPMCDME-16985)', () => {
  const made: string[] = [];
  let parent = '';
  let clone = '';

  function runGit(cwd: string, ...args: string[]): void {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_CONFIG_NOSYSTEM') delete env[key];
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      env,
      stdio: 'pipe',
    });
  }

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'codemie-native-loc-'));
    made.push(parent);
    clone = join(parent, 'clone');
    mkdirSync(clone);
    runGit(clone, 'init', '-q', '-b', 'feat/x');
    runGit(clone, 'commit', '-q', '--allow-empty', '-m', 'init');
  });

  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function depsFor(agentName: string, parsedSession: unknown, projectPath?: string): NativeLoaderDeps {
    return {
      trackedLogPaths: () => new Set(),
      discover: async () => [
        { agentName, descriptor: { sessionId: 's1', filePath: '/logs/s1.jsonl', createdAt: 1, agentName, projectPath } },
      ],
      parse: async () => parsedSession as never,
      realPath: (p) => p,
      hasOwnershipMarker: () => false,
    };
  }

  it('claude: exports the inner clone and its branch when the first cwd is the non-git parent', async () => {
    const p = {
      sessionId: 's1',
      agentName: 'claude',
      metadata: {},
      messages: [
        { type: 'user', timestamp: '2026-06-08T10:00:00Z', cwd: parent, gitBranch: 'HEAD' },
        { type: 'assistant', timestamp: '2026-06-08T10:01:00Z', cwd: clone, gitBranch: 'HEAD', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
      ],
      metrics: { tools: {} },
    };
    const [raw] = await loadNativeSessions(undefined, depsFor('claude', p));
    expect(raw.startEvent!.data.workingDirectory).toBe(clone);
    expect(raw.deltas[0].gitBranch).toBe('feat/x');
  });

  it('claude: exports the parent when every cwd is the non-git parent', async () => {
    const p = {
      sessionId: 's1',
      agentName: 'claude',
      metadata: {},
      messages: [
        { type: 'assistant', timestamp: '2026-06-08T10:01:00Z', cwd: parent, gitBranch: 'HEAD', message: { role: 'assistant', model: 'claude-sonnet-4-6' } },
      ],
      metrics: { tools: {} },
    };
    const [raw] = await loadNativeSessions(undefined, depsFor('claude', p));
    expect(raw.startEvent!.data.workingDirectory).toBe(parent);
    expect(raw.deltas[0].gitBranch).not.toBe('HEAD');
  });

  it('codex: resolves from meta.projectPath and never exports HEAD', async () => {
    const p = {
      sessionId: 's1',
      agentName: 'codex',
      metadata: { projectPath: clone, branch: 'HEAD' },
      messages: [],
      metrics: { tools: {} },
    };
    const [raw] = await loadNativeSessions(undefined, depsFor('codex', p));
    expect(raw.startEvent!.data.workingDirectory).toBe(clone);
    expect(raw.deltas[0].gitBranch).toBe('feat/x');
  });

  it('pi: resolves the branch from the header cwd', async () => {
    const p = { sessionId: 's1', agentName: 'pi', metadata: { projectPath: clone }, messages: [], metrics: { tools: {} } };
    const [raw] = await loadNativeSessions(undefined, depsFor('pi', p));
    expect(raw.startEvent!.data.workingDirectory).toBe(clone);
    expect(raw.deltas[0].gitBranch).toBe('feat/x');
  });

  it('agy: resolves the branch from the descriptor project path', async () => {
    const p = { sessionId: 's1', agentName: 'agy', metadata: {}, messages: [], metrics: { tools: {} } };
    const [raw] = await loadNativeSessions(undefined, depsFor('agy', p, clone));
    expect(raw.startEvent!.data.workingDirectory).toBe(clone);
    expect(raw.deltas[0].gitBranch).toBe('feat/x');
  });
});
