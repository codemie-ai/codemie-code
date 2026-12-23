import { describe, it, expect, vi } from 'vitest';
import { createHealthCommand, runHealth, type HealthCommandDeps } from '../command.js';
import type { HealthInput } from '../compose.js';
import type { HealthResult } from '../contract.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';

const OK: HealthResult = {
  schema: 1, scope: 'session', mode: 'otel', state: 'collected', level: 'ok', reason: 'ok',
  signals: [{ signal: 'proxy', level: 'ok', reason: 'ok' }],
};

function deps(extra: Partial<HealthCommandDeps> = {}): HealthCommandDeps & { out: string[]; codes: number[] } {
  const out: string[] = [];
  const codes: number[] = [];
  return {
    out,
    codes,
    env: { CODEMIE_SESSION_ID: 'sess-1', CODEMIE_AGENT: 'claude', CODEMIE_SESSION_ANALYTICS_KEY: 'test-key' },
    cwd: () => '/work',
    resolve: async () => ({ collection: { kind: 'backend', launch: null }, mode: 'otel' }),
    compose: vi.fn(async () => OK),
    write: async (text: string) => { out.push(text); },
    exit: (code: number) => { codes.push(code); },
    ...extra,
  };
}

describe('runHealth', () => {
  it('fills the composer inputs from env and cwd, prints parseable JSON and exits 0', async () => {
    const d = deps();
    await runHealth(d);
    const input = (d.compose as ReturnType<typeof vi.fn>).mock.calls[0][0] as HealthInput;
    expect(input).toMatchObject({ cwd: '/work', sessionId: 'sess-1', connector: CLAUDE_CODE_OTLP_AGENT_NAME, collection: { kind: 'backend', launch: null } });
    expect(input.env).toBe(d.env);
    expect(JSON.parse(d.out.join(''))).toEqual(OK);
    expect(d.out.join('')).toContain('\n  "schema": 1');
    expect(d.codes).toEqual([0]);
  });

  it('without CODEMIE_SESSION_ID passes no session id', async () => {
    const d = deps({ env: {} });
    await runHealth(d);
    const input = (d.compose as ReturnType<typeof vi.fn>).mock.calls[0][0] as HealthInput;
    expect(input.sessionId).toBeUndefined();
    expect(input.connector).toBeUndefined();
  });

  it('a thrown error still prints an unknown result and exits 0, without a stack trace', async () => {
    const d = deps({ compose: async () => { throw new Error('boom at /secret/path with test-key'); } });
    await runHealth(d);
    const text = d.out.join('');
    const parsed = JSON.parse(text) as HealthResult;
    expect(parsed).toMatchObject({ schema: 1, scope: 'session', mode: 'otel', level: 'unknown', reason: 'other', signals: [] });
    expect(text).not.toContain('boom');
    expect(text).not.toContain('test-key');
    expect(d.codes).toEqual([0]);
  });

  it('a failing collection resolve still prints an unknown result', async () => {
    const d = deps({ env: {}, resolve: async () => { throw new Error('unreadable'); } });
    await runHealth(d);
    expect(JSON.parse(d.out.join(''))).toMatchObject({ schema: 1, scope: 'machine', level: 'unknown' });
    expect(d.codes).toEqual([0]);
  });

  it('a composer that never settles still prints within the deadline, reason timeout', async () => {
    const d = deps({ compose: () => new Promise<HealthResult>(() => undefined), deadlineMs: 50 });
    await runHealth(d);
    expect(JSON.parse(d.out.join(''))).toMatchObject({ level: 'unknown', reason: 'timeout' });
    expect(d.codes).toEqual([0]);
  });

  it('a slow resolve shortens the composer budget, so its per-signal grades are printed, not discarded', async () => {
    const TIMED_OUT: HealthResult = {
      ...OK, level: 'unknown', reason: 'timeout',
      signals: [{ signal: 'proxy', level: 'unknown', reason: 'timeout' }, { signal: 'otel-delivery', level: 'unknown', reason: 'timeout' }],
    };
    const budgets: number[] = [];
    const d = deps({
      deadlineMs: 900,
      resolve: () => new Promise((resolve) => setTimeout(() => resolve({ collection: { kind: 'backend', launch: null }, mode: 'otel' }), 200)),
      // A composer that runs to its whole budget, as composeHealth does on a slow upstream.
      compose: (_input, budgetMs) => new Promise<HealthResult>((resolve) => {
        budgets.push(budgetMs ?? Infinity);
        setTimeout(() => resolve(TIMED_OUT), budgetMs ?? 60_000);
      }),
    });
    await runHealth(d);
    expect(budgets[0]).toBeGreaterThan(0);
    expect(budgets[0]).toBeLessThanOrEqual(900 - 500 - 200 + 20);
    expect(JSON.parse(d.out.join(''))).toEqual(TIMED_OUT);
  });

  it('closes reasons and fixes through the serializer', async () => {
    const leaky: HealthResult = { ...OK, reason: 'ECONNREFUSED 127.0.0.1:4000', fix: { text: 'x', command: 'open https://login.example.com' } };
    const d = deps({ compose: async () => leaky });
    await runHealth(d);
    const text = d.out.join('');
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('login.example.com');
  });
});

describe('codemie analytics health', () => {
  it('is registered next to sync with a --json option and no --session option', async () => {
    const { createAnalyticsCommand } = await import('../../index.js');
    const health = createAnalyticsCommand().commands.find((c) => c.name() === 'health');
    expect(health).toBeDefined();
    const flags = health!.options.map((o) => o.long);
    expect(flags).toContain('--json');
    expect(flags).not.toContain('--session');
  });

  it('createHealthCommand builds the health command', () => {
    expect(createHealthCommand().name()).toBe('health');
  });
});

describe('COMMAND_DEADLINE_MS', () => {
  it('is the composer deadline plus a margin', async () => {
    const { COMMAND_DEADLINE_MS } = await import('../command.js');
    const { HEALTH_DEADLINE_MS } = await import('../compose.js');
    expect(COMMAND_DEADLINE_MS).toBeGreaterThan(HEALTH_DEADLINE_MS);
    expect(COMMAND_DEADLINE_MS - HEALTH_DEADLINE_MS).toBeLessThanOrEqual(1000);
  });
});
