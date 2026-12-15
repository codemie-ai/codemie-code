import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeEventId, resetEventKeyCache } from '../claude-code-otlp.event-id.js';

/** The built event supplies type/session; the payload is the record before enrichment. */
const event = (type: string, sessionId = 's1') => ({ type, session_id: sessionId });

describe('buildClaudeEventId', () => {
  it('builds <type>:<session_id>:<discriminator>', () => {
    expect(buildClaudeEventId(event('agent.session.env'), { provider: 'anthropic' }, 't')).toMatch(
      /^agent\.session\.env:s1:[0-9a-f]{64}$/
    );
  });

  it('content-hashes agent.session.env with the hook time, so a later snapshot is not deduped as stale', () => {
    const snapshot = { provider: 'anthropic', configured_model: 'm' };

    const first = buildClaudeEventId(event('agent.session.env'), snapshot, 't1');
    // An exact resend (same built record) keeps its id; a new occurrence gets a fresh one, so the
    // backend stores it and keeps the latest value by timestamp.
    expect(buildClaudeEventId(event('agent.session.env'), snapshot, 't1')).toBe(first);
    expect(buildClaudeEventId(event('agent.session.env'), snapshot, 't2')).not.toBe(first);
  });

  it('gives a newer version of every growing record a new id (usage.request, subagent.usage, session.env)', () => {
    const usageBefore = {
      request_id: 'req_a',
      model: 'claude-sonnet-4-5-20250929',
      output_tokens: 10,
      timestamp: '2026-10-01T00:00:00.000Z',
    };
    const subagentBefore = { agent_id: 'a1', api_calls: 1, ended_at: '2026-10-01T00:00:00.000Z' };
    const envBefore = { configured_model: 'opus' };

    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['agent.usage.request', usageBefore, { ...usageBefore, output_tokens: 40 }],
      ['agent.subagent.usage', subagentBefore, { ...subagentBefore, api_calls: 2, ended_at: '2026-10-01T00:05:00.000Z' }],
      ['agent.session.env', envBefore, { configured_model: 'sonnet' }],
    ];

    for (const [type, before, after] of cases) {
      const beforeId = buildClaudeEventId(event(type), before, 't');
      // An exact resend of the earlier record still reuses its id...
      expect(buildClaudeEventId(event(type), before, 't')).toBe(beforeId);
      // ...while a newer version must be stored as a new record.
      expect(buildClaudeEventId(event(type), after, 't')).not.toBe(beforeId);
    }
  });

  it('keys agent.git.snapshot by git_head_end, falling back to the content hash without one', () => {
    expect(buildClaudeEventId(event('agent.git.snapshot'), { git_head_end: 'abc123' }, 't')).toBe(
      'agent.git.snapshot:s1:git-snapshot:abc123'
    );
    expect(buildClaudeEventId(event('agent.git.snapshot'), { git_head_end: '' }, 't')).toMatch(
      /^agent\.git\.snapshot:s1:[0-9a-f]{64}$/
    );
  });

  it('keys agent.session.summary by phase and ended_at', () => {
    const timestamp = '2026-10-01T00:00:00.000Z';

    expect(buildClaudeEventId(event('agent.session.summary'), { is_final: true, timestamp }, 't')).toBe(
      `agent.session.summary:s1:summary:final:${timestamp}`
    );
    expect(buildClaudeEventId(event('agent.session.summary'), { is_final: false, timestamp }, 't')).toBe(
      `agent.session.summary:s1:summary:incremental:${timestamp}`
    );
  });

  describe('agent.session.summary with price_meta', () => {
    const timestamp = '2026-10-01T00:00:00.000Z';
    const meta = (input: number, sourceDate = '2026-12-01') => ({
      version: 1,
      source: 'litellm',
      source_date: sourceDate,
      models: { 'claude-sonnet-4-5': { input, output: 1.5e-5 } },
    });
    const summaryId = (payload: Record<string, unknown>) =>
      buildClaudeEventId(event('agent.session.summary'), payload, 't');

    it('shares one id for equal phase, timestamp and meta, so an identical re-send dedups', () => {
      const first = summaryId({ is_final: true, timestamp, price_meta: meta(3e-6) });
      expect(summaryId({ is_final: true, timestamp, price_meta: meta(3e-6) })).toBe(first);
      expect(first).toMatch(/^agent\.session\.summary:s1:summary:final:2026-10-01T00:00:00\.000Z:[0-9a-f]{12}$/);
    });

    it('gets a new id when the meta changes', () => {
      expect(summaryId({ is_final: true, timestamp, price_meta: meta(4e-6) })).not.toBe(
        summaryId({ is_final: true, timestamp, price_meta: meta(3e-6) })
      );
    });

    it('keeps the id when only source_date changes', () => {
      expect(summaryId({ is_final: true, timestamp, price_meta: meta(3e-6, '2026-12-02') })).toBe(
        summaryId({ is_final: true, timestamp, price_meta: meta(3e-6) })
      );
    });

    it('keeps today\'s id byte-for-byte without a meta', () => {
      expect(summaryId({ is_final: true, timestamp })).toBe(`agent.session.summary:s1:summary:final:${timestamp}`);
      expect(summaryId({ is_final: false, started_at: timestamp })).toBe(
        `agent.session.summary:s1:summary:incremental:${timestamp}`
      );
    });
  });

  it('keys agent.session.compact.done by its boundary timestamp', () => {
    expect(
      buildClaudeEventId(event('agent.session.compact.done'), { timestamp: '2026-10-01T00:10:00.000Z' }, 't')
    ).toBe('agent.session.compact.done:s1:compact-done:2026-10-01T00:10:00.000Z');
  });

  it('keys a floor decision by its kind, outcome and occurrence, whenever and however often it is sent', () => {
    const payload = { floor_kind: 'flows', floor_outcome: 'hold', occurrence: 2 };

    expect(buildClaudeEventId(event('agent.floor.decision'), payload, 't1')).toBe(
      'agent.floor.decision:s1:floor:flows:hold:2'
    );
    expect(buildClaudeEventId(event('agent.floor.decision'), payload, 't2')).toBe(
      'agent.floor.decision:s1:floor:flows:hold:2'
    );
  });

  it('keys a floor decision of a named start by the start and its place in it, not by the session occurrence', () => {
    const decision = (start: string, seq: number, occurrence: number) =>
      buildClaudeEventId(
        event('agent.floor.decision'),
        { floor_kind: 'flows', floor_outcome: 'hold', floor_start: start, floor_seq: seq, occurrence },
        't'
      );

    expect(decision('k3x9a1', 1, 1)).toBe('agent.floor.decision:s1:floor:k3x9a1:flows:hold:1');
    // Re-sent after a lost cursor: the occurrence starts again, the start and its place do not.
    expect(decision('k3x9a1', 1, 7)).toBe(decision('k3x9a1', 1, 1));
    // The first hold of another start is another decision.
    expect(decision('p0q2zz', 1, 1)).not.toBe(decision('k3x9a1', 1, 1));
  });

  it('keys the floor CLI state once per session', () => {
    expect(buildClaudeEventId(event('agent.floor.cli'), { floor_cli: { gh: 'signed-in' } }, 't1')).toBe('agent.floor.cli:s1:cli');
    expect(buildClaudeEventId(event('agent.floor.cli'), { floor_cli: { gh: 'missing' } }, 't2')).toBe('agent.floor.cli:s1:cli');
  });

  it('content-hashes a native hook event: same payload + timestamp matches, a new hook time does not', () => {
    const payload = { tool_name: 'Read', tool_use_id: 'tu-1' };

    const first = buildClaudeEventId(event('agent.tool.start'), payload, 't1');
    expect(first).toMatch(/^agent\.tool\.start:s1:[0-9a-f]{64}$/);
    expect(buildClaudeEventId(event('agent.tool.start'), payload, 't1')).toBe(first);
    expect(buildClaudeEventId(event('agent.tool.start'), payload, 't2')).not.toBe(first);
  });

  it('content-hashes an event type without a template', () => {
    expect(buildClaudeEventId(event('agent.event'), { a: 1 }, 't')).toMatch(/^agent\.event:s1:[0-9a-f]{64}$/);
  });
});

describe('buildClaudeEventId under reduction', () => {
  let home: string;
  const savedHome = process.env.CODEMIE_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'codemie-event-key-'));
    process.env.CODEMIE_HOME = home;
    resetEventKeyCache();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    resetEventKeyCache();
    rmSync(home, { recursive: true, force: true });
  });

  const hook = (prompt: string) => ({ prompt });

  it('keeps unreduced ids equal to the unkeyed hash, with or without the option', () => {
    const payload = { provider: 'anthropic' };
    const plain = buildClaudeEventId(event('agent.event'), payload, 't');
    expect(buildClaudeEventId(event('agent.event'), payload, 't', { reduced: false })).toBe(plain);
    expect(plain).toBe(
      `agent.event:s1:${createHash('sha256').update('{"provider":"anthropic","timestamp":"t"}').digest('hex')}`
    );
  });

  it('keys a reduced id: it differs from the unkeyed hash and is stable across calls', () => {
    const reduced = buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true });
    expect(reduced).toMatch(/^agent\.event:s1:[0-9a-f]{64}$/);
    expect(reduced).not.toBe(buildClaudeEventId(event('agent.event'), hook('secret'), 't'));
    expect(buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true })).toBe(reduced);
    resetEventKeyCache();
    expect(buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true })).toBe(reduced);
  });

  it('gives two distinct prompts distinct reduced ids', () => {
    const a = buildClaudeEventId(event('agent.event'), hook('one'), 't', { reduced: true });
    const b = buildClaudeEventId(event('agent.event'), hook('two'), 't', { reduced: true });
    expect(a).not.toBe(b);
  });

  it('cannot be reproduced by hashing a guessed payload', () => {
    const guess = createHash('sha256').update('{"prompt":"secret","timestamp":"t"}').digest('hex');
    expect(buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true })).not.toContain(guess);
  });

  it('writes the key once, 32 bytes, mode 0600', () => {
    buildClaudeEventId(event('agent.event'), hook('x'), 't', { reduced: true });
    const keyPath = join(home, 'analytics-event-key');
    const first = readFileSync(keyPath);
    expect(first.length).toBe(32);
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    resetEventKeyCache();
    buildClaudeEventId(event('agent.event'), hook('y'), 't', { reduced: true });
    expect(readFileSync(keyPath).equals(first)).toBe(true);
  });

  it('does not touch the key file for unreduced ids', () => {
    buildClaudeEventId(event('agent.event'), hook('x'), 't');
    expect(existsSync(join(home, 'analytics-event-key'))).toBe(false);
  });

  it('falls back to a random per-process key, never the unkeyed hash, when the key cannot be stored', () => {
    // A file where the home directory should be makes the key unreadable and uncreatable.
    const blocker = join(home, 'blocker');
    writeFileSync(blocker, 'x');
    process.env.CODEMIE_HOME = blocker;
    resetEventKeyCache();
    const first = buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true });
    expect(first).not.toBe(buildClaudeEventId(event('agent.event'), hook('secret'), 't'));
    expect(buildClaudeEventId(event('agent.event'), hook('secret'), 't', { reduced: true })).toBe(first);
  });
});
