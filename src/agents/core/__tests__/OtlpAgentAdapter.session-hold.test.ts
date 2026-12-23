/**
 * A session-proxy hook whose evidence stamp finds no usable login (CR-007, Behaviour 6): the batch is not dropped and
 * not stamped: it is posted to the launch's session proxy as a hold bound to the session's destination.
 * Real stamp and adapter flow; the credential lookup, the hook config and the git remote are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const credentialsMock = vi.hoisted(() => vi.fn());
vi.mock('../hook-credentials.js', () => ({ resolveHookCredentials: credentialsMock }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  getRawGitOrigin: async () => undefined,
}));
vi.mock('../event-fields/repo-fields.js', () => ({ resolveRepoFields: async () => ({}) }));

import { BackendPolicy, SessionProxyPolicy } from '../collection-policy.js';
import { OtlpAgentAdapter } from '../OtlpAgentAdapter.js';
import type { ForwardDecision, OtlpHookContext } from '../OtlpAgentAdapter.js';

const SESSION = '5f0c2c1e-7d0f-4a57-9a55-1c2f6f1f2a13';

class StampingAdapter extends OtlpAgentAdapter<{ cwd: string }> {
  readonly name = 'claude-code-otlp';
  finalized: boolean[] = [];
  protected parseHookInput(raw: string) {
    return JSON.parse(raw) as { cwd: string };
  }
  protected extractHookContext(input: { cwd: string }): OtlpHookContext {
    return { cwd: input.cwd, sessionId: SESSION, evidenceInputs: { routing: { routed: true, routing_proof: 'proven' } } };
  }
  protected override sessionIdOf(): string {
    return SESSION;
  }
  protected async isTracked(): Promise<boolean> {
    return true;
  }
  protected async evaluate(): Promise<ForwardDecision> {
    return {
      decision: 'forward',
      payload: [{ session_id: SESSION, type: 'agent.session.start' }],
      finalize: async (accepted) => {
        this.finalized.push(accepted);
      },
    };
  }
  protected async resolveAgentFields(): Promise<Record<string, unknown>> {
    return {};
  }
  protected resolveEventType(): string {
    return 'fake.event';
  }
  protected buildEventId(): string {
    return 'event-1';
  }
}

describe('a session-proxy hook with no usable login', () => {
  let home = '';
  let cwd = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'otlp-hold-home-'));
    cwd = await mkdtemp(join(tmpdir(), 'otlp-hold-cwd-'));
    vi.stubEnv('CODEMIE_HOME', home);
    credentialsMock.mockReset().mockResolvedValue(null);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  const destination = {
    project: 'launch-project',
    environmentUrl: 'https://env.example.com/code-assistant-api',
    owner: 'dev@example.com',
    source: 'session-proxy' as const,
  };

  it('posts the built events to its session proxy as a hold for the destination owner and counts the batch as accepted', async () => {
    const forward = vi.fn(async () => true);
    const adapter = new StampingAdapter();

    await adapter.processOtlpEvent(JSON.stringify({ cwd }), {
      ensureOtlpProxy: vi.fn(),
      policy: new SessionProxyPolicy(),
      destination,
      forwardOtlpEventsToSpool: forward,
    } as never);

    expect(forward).toHaveBeenCalledTimes(1);
    const [events, agentName, opts] = forward.mock.calls[0] as unknown as [
      Record<string, unknown>[],
      string,
      { ownerPending?: { fields: Record<string, unknown>; cwd: string }; evidenceV?: number; evidenceLoss?: unknown; destination?: unknown },
    ];
    expect(agentName).toBe('claude-code-otlp');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ session_id: SESSION, type: 'agent.session.start', codemie_project_name: 'launch-project' });
    expect(opts.ownerPending).toMatchObject({ cwd, fields: { session_id: SESSION, project: 'launch-project' } });
    // Held, not stamped and not reported lost.
    expect(opts.evidenceV).toBeUndefined();
    expect(opts.evidenceLoss).toBeUndefined();
    expect(opts.destination).toEqual(destination);
    expect(adapter.finalized).toEqual([true]);
  });

  it('a session proxy that does not take the hold leaves the batch unaccepted: the next hook sends it again', async () => {
    const forward = vi.fn(async () => false);
    const adapter = new StampingAdapter();

    await adapter.processOtlpEvent(JSON.stringify({ cwd }), {
      ensureOtlpProxy: vi.fn(),
      policy: new SessionProxyPolicy(),
      destination,
      forwardOtlpEventsToSpool: forward,
    } as never);

    expect(adapter.finalized).toEqual([false]);
  });

  it('a background hook with no login is unchanged: nothing is posted as a hold', async () => {
    const forward = vi.fn(async () => true);

    await new StampingAdapter().processOtlpEvent(JSON.stringify({ cwd }), {
      ensureOtlpProxy: vi.fn(),
      policy: new BackendPolicy(),
      forwardOtlpEventsToSpool: forward,
    } as never);

    expect(forward.mock.calls.some((call) => (call as unknown as [unknown, unknown, { ownerPending?: unknown }?])[2]?.ownerPending)).toBe(false);
  });
});
