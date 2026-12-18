import { describe, it, expect, vi } from 'vitest';
import { sessionCollectionState, type SessionStateDeps, type SessionStateInput } from '../session.js';
import { WORK_CONSENT_FIX } from '../../../proxy/session-state.js';
import { HOOKS_FIX } from '../contract.js';
import { recordKey } from '@/agents/core/evidence/record-store.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import type { EvidenceRecord } from '@/agents/core/evidence/record-store.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { COPILOT_CHAT_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.constants.js';

const CLAUDE = CLAUDE_CODE_OTLP_AGENT_NAME;
const COPILOT = COPILOT_CLI_OTLP_AGENT_NAME;
const CWD = '/work/secret-project';
const OWNER = 'dev@example.com';
const ENV_URL = 'https://codemie.example.com/code-assistant-api';

/** A session-proxy launch's env: its intake and the destination the launcher recorded. */
const SESSION_PROXY_ENV: NodeJS.ProcessEnv = {
  CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:4555',
  CODEMIE_SESSION_ANALYTICS_KEY: 'test-key',
  CODEMIE_SESSION_ANALYTICS_OWNER: OWNER,
  CODEMIE_SESSION_ANALYTICS_ENV_URL: ENV_URL,
  CODEMIE_PROJECT: 'acme',
};
const KEY = recordKey(apiIdentity(ENV_URL), ownerHash(OWNER), 'sess-1');

function record(extra: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    schema: 1, created: 1, last_used: 1, session_id: 'sess-1', launch_mode: 'managed', routed_via_codemie: false,
    routing_proof: 'proven', project: 'acme', project_source: 'linked_folder', api_identity: apiIdentity(ENV_URL),
    owner_hash: ownerHash(OWNER), funding_route: 'subscription', collection_generation: 0, ...extra,
  };
}

function deps(overrides: Partial<SessionStateDeps> = {}): SessionStateDeps {
  return {
    gate: vi.fn(async () => ({ tracked: true })),
    isConnected: vi.fn(async () => true),
    connectedConnectors: vi.fn(async () => [CLAUDE]),
    stopReason: vi.fn(async () => undefined),
    sessionRecord: vi.fn(async () => undefined),
    consentFor: vi.fn(async () => ({ kind: 'none' as const })),
    agentSessionId: vi.fn(async () => undefined),
    daemonSessionLine: vi.fn(async () => undefined),
    ...overrides,
  };
}

function input(extra: Partial<SessionStateInput> = {}): SessionStateInput {
  return { mode: 'otel', env: {}, cwd: CWD, sessionId: 'sess-1', connector: CLAUDE, ...extra };
}

describe('sessionCollectionState: scope', () => {
  it('is machine without a session id, never session', async () => {
    const r = await sessionCollectionState(input({ sessionId: undefined }), deps());
    expect(r.scope).toBe('machine');
  });
  it('is machine for a blank session id', async () => {
    expect((await sessionCollectionState(input({ sessionId: '  ' }), deps())).scope).toBe('machine');
  });
  it('is session with a session id', async () => {
    const r = await sessionCollectionState(input(), deps());
    expect(r).toEqual({ scope: 'session', state: 'collected', reason: 'ok' });
  });
});

describe('sessionCollectionState: not collected on purpose', () => {
  it('mode none (a JWT launch) is not collected, collection_disabled, without a fix', async () => {
    const d = deps();
    const r = await sessionCollectionState(input({ mode: 'none', env: { CODEMIE_SESSION_ANALYTICS_OFF: 'jwt' } }), d);
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'collection_disabled' });
    expect(d.gate).not.toHaveBeenCalled();
  });
  it('a disabled connector is collection_disabled', async () => {
    const r = await sessionCollectionState(input(), deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'disabled' })) }));
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'collection_disabled' });
  });
  it('a Copilot connector with analytics disabled is collection_disabled', async () => {
    const r = await sessionCollectionState(
      input({ connector: COPILOT }),
      deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'analytics-disabled' })) })
    );
    expect(r.reason).toBe('collection_disabled');
  });
  it('an excluded project is project_excluded, the gate asked for cwd of the session connector', async () => {
    const d = deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'project-excluded' })) });
    const r = await sessionCollectionState(input(), d);
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'project_excluded' });
    expect(d.gate).toHaveBeenCalledWith(CLAUDE, CWD);
  });
  it('a folder outside the connector scope is project_excluded', async () => {
    const r = await sessionCollectionState(input(), deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'not-in-allowlist' })) }));
    expect(r.reason).toBe('project_excluded');
  });
  it('missing hooks are hooks_not_installed with the connector connect fix', async () => {
    const r = await sessionCollectionState(input(), deps({ isConnected: vi.fn(async () => false) }));
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'hooks_not_installed', fix: HOOKS_FIX[CLAUDE] });
  });
  it('a Copilot connector that is not connected is hooks_not_installed with its fix', async () => {
    const r = await sessionCollectionState(
      input({ connector: COPILOT }),
      deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'scope-disabled' })) })
    );
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'hooks_not_installed', fix: HOOKS_FIX[COPILOT] });
  });
  it('a session agent with no analytics connector is not_configured', async () => {
    const r = await sessionCollectionState(input({ connector: undefined }), deps());
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'not_configured' });
  });
  it('a session-proxy launch is always tracked: no gate, no hooks check', async () => {
    const d = deps({ gate: vi.fn(async () => ({ tracked: false, reason: 'disabled' })), isConnected: vi.fn(async () => false) });
    const r = await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d);
    expect(r.state).toBe('collected');
    expect(d.gate).not.toHaveBeenCalled();
  });
});

describe('sessionCollectionState: a gate fault is not an opt-out (CR-007)', () => {
  it.each(['preferences-corrupt', 'scope-corrupt', 'allowlist-unresolved'])('%s is not collected, reason other, no fix', async (reason) => {
    const r = await sessionCollectionState(input(), deps({ gate: vi.fn(async () => ({ tracked: false, reason })) }));
    expect(r).toEqual({ scope: 'session', state: 'not-collected', reason: 'other' });
  });

  it('at machine scope too', async () => {
    const r = await sessionCollectionState(
      input({ sessionId: undefined, connector: undefined }),
      deps({ connectedConnectors: vi.fn(async () => [CLAUDE]), gate: vi.fn(async () => ({ tracked: false, reason: 'allowlist-unresolved' })) })
    );
    expect(r).toEqual({ scope: 'machine', state: 'not-collected', reason: 'other', connector: CLAUDE });
  });
});

describe('sessionCollectionState: machine scope', () => {
  const machine = (extra: Partial<SessionStateInput> = {}) => input({ sessionId: undefined, connector: undefined, ...extra });

  it('is not_configured with no connected connector', async () => {
    const r = await sessionCollectionState(machine(), deps({ connectedConnectors: vi.fn(async () => []) }));
    expect(r).toEqual({ scope: 'machine', state: 'not-collected', reason: 'not_configured' });
  });
  it('is collected when any connected connector collects for the folder', async () => {
    const gate = vi.fn(async (id: string) => (id === CLAUDE ? { tracked: false, reason: 'disabled' } : { tracked: true }));
    const r = await sessionCollectionState(machine(), deps({ connectedConnectors: vi.fn(async () => [CLAUDE, COPILOT]), gate }));
    expect(r).toEqual({ scope: 'machine', state: 'collected', reason: 'ok' });
  });
  it('is not collected, with the first connector reason, when none collects', async () => {
    const gate = vi.fn(async (id: string) => ({ tracked: false, reason: id === CLAUDE ? 'project-excluded' : 'analytics-disabled' }));
    const r = await sessionCollectionState(
      machine(),
      deps({ connectedConnectors: vi.fn(async () => [CLAUDE, COPILOT_CHAT_OTLP_AGENT_NAME]), gate })
    );
    expect(r).toEqual({ scope: 'machine', state: 'not-collected', reason: 'project_excluded', connector: CLAUDE });
  });
  it('carries the connector whose hooks are missing, so its connect fix can be printed', async () => {
    const r = await sessionCollectionState(
      machine(),
      deps({ connectedConnectors: vi.fn(async () => [CLAUDE]), isConnected: vi.fn(async () => false) })
    );
    expect(r).toEqual({ scope: 'machine', state: 'not-collected', reason: 'hooks_not_installed', fix: HOOKS_FIX[CLAUDE], connector: CLAUDE });
  });
  it('is never held: there is no session to read a funding route for', async () => {
    const d = deps();
    const r = await sessionCollectionState(machine({ env: SESSION_PROXY_ENV }), d);
    expect(r.state).toBe('collected');
    expect(d.sessionRecord).not.toHaveBeenCalled();
  });
});

describe('sessionCollectionState: held for work consent', () => {
  it('a personal-subscription session without project consent for cwd is held, with the consent fix', async () => {
    const d = deps({ sessionRecord: vi.fn(async () => record()) });
    const r = await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d);
    expect(r).toEqual({ scope: 'session', state: 'held', reason: 'work_consent_required', fix: WORK_CONSENT_FIX });
    expect(d.sessionRecord).toHaveBeenCalledWith(KEY);
    expect(d.consentFor).toHaveBeenCalledWith(
      expect.objectContaining({ owner_hash: ownerHash(OWNER), api_identity: apiIdentity(ENV_URL), project: 'acme' }),
      CWD
    );
  });
  it('a consented project is collected', async () => {
    const d = deps({
      sessionRecord: vi.fn(async () => record()),
      consentFor: vi.fn(async () => ({ kind: 'found' as const, ref: 'abc' })),
    });
    expect((await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d)).state).toBe('collected');
  });
  it('an API-key session needs no consent', async () => {
    const d = deps({ sessionRecord: vi.fn(async () => record({ funding_route: 'api_based' })) });
    expect((await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d)).state).toBe('collected');
  });
  it('a stop marker for work consent is held, read under the session record key', async () => {
    const d = deps({ stopReason: vi.fn(async () => 'work_consent_required' as const) });
    const r = await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d);
    expect(r).toEqual({ scope: 'session', state: 'held', reason: 'work_consent_required', fix: WORK_CONSENT_FIX });
    expect(d.stopReason).toHaveBeenCalledWith(KEY);
  });
  it('an unreadable marker falls back to the consent store', async () => {
    const d = deps({
      stopReason: vi.fn(async () => {
        throw new Error('EACCES /home/dev/.codemie/evidence');
      }),
      sessionRecord: vi.fn(async () => record()),
    });
    const r = await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d);
    expect(r.state).toBe('held');
    expect(d.consentFor).toHaveBeenCalled();
  });
  it('without an owner the marker and record are skipped', async () => {
    const env = { ...SESSION_PROXY_ENV, CODEMIE_SESSION_ANALYTICS_OWNER: '' };
    const d = deps({ sessionRecord: vi.fn(async () => record()) });
    const r = await sessionCollectionState(input({ env }), d);
    expect(r.state).toBe('collected');
    expect(d.stopReason).not.toHaveBeenCalled();
    expect(d.sessionRecord).not.toHaveBeenCalled();
  });
  it('a consent store that cannot tell is not a hold', async () => {
    const d = deps({ sessionRecord: vi.fn(async () => record()), consentFor: vi.fn(async () => ({ kind: 'unknown' as const })) });
    expect((await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d)).state).toBe('collected');
  });
  it('carries no env value, key, URL or path', async () => {
    const d = deps({ sessionRecord: vi.fn(async () => record()) });
    const text = JSON.stringify(await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d));
    for (const secret of [OWNER, ENV_URL, 'test-key', '127.0.0.1', CWD, 'acme', KEY]) expect(text).not.toContain(secret);
  });
});

describe('sessionCollectionState: a personal-subscription session the background daemon holds', () => {
  /** A personal-subscription launch: no session proxy, reported by the background daemon. */
  const SUBSCRIPTION_ENV: NodeJS.ProcessEnv = { CODEMIE_PROVIDER: 'anthropic-subscription' };
  const AGENT_SESSION = 'agent-sess-1';
  const WAITING = { state: 'waiting_consent' as const, reason: 'work_consent_required' };

  function daemon(line: Awaited<ReturnType<SessionStateDeps['daemonSessionLine']>>, extra: Partial<SessionStateDeps> = {}) {
    return deps({ agentSessionId: vi.fn(async () => AGENT_SESSION), daemonSessionLine: vi.fn(async () => line), ...extra });
  }

  it('a daemon line waiting for work consent is held, with the consent fix, read under the agent session id', async () => {
    const d = daemon(WAITING);
    const r = await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), d);
    expect(r).toEqual({ scope: 'session', state: 'held', reason: 'work_consent_required', fix: WORK_CONSENT_FIX });
    expect(d.agentSessionId).toHaveBeenCalledWith('sess-1');
    expect(d.daemonSessionLine).toHaveBeenCalledWith(AGENT_SESSION);
    expect(d.sessionRecord).not.toHaveBeenCalled();
    expect(d.stopReason).not.toHaveBeenCalled();
  });
  it.each([
    ['not sent yet', { state: 'not_sent' as const }],
    ['waiting for login', { state: 'waiting_login' as const }],
    ['nothing unsent', { state: null }],
    ['not queued', undefined],
  ])('a daemon line %s is collected', async (_name, line) => {
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), daemon(line))).state).toBe('collected');
  });
  it('without a correlated agent session id the daemon is not read', async () => {
    const d = daemon(WAITING, { agentSessionId: vi.fn(async () => undefined) });
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), d)).state).toBe('collected');
    expect(d.daemonSessionLine).not.toHaveBeenCalled();
  });
  it('an unreadable daemon queue is not held', async () => {
    const d = daemon(WAITING, {
      daemonSessionLine: vi.fn(async () => {
        throw new Error('EACCES /home/dev/.codemie/spool');
      }),
    });
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), d)).state).toBe('collected');
  });
  it('an unreadable session record is not held', async () => {
    const d = daemon(WAITING, {
      agentSessionId: vi.fn(async () => {
        throw new Error('EACCES /home/dev/.codemie/sessions');
      }),
    });
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), d)).state).toBe('collected');
  });
  it('a connector that does not collect answers first: the daemon is not read', async () => {
    const d = daemon(WAITING, { gate: vi.fn(async () => ({ tracked: false, reason: 'project-excluded' })) });
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV }), d)).state).toBe('not-collected');
    expect(d.daemonSessionLine).not.toHaveBeenCalled();
  });
  it('a session-proxy launch never reads the daemon', async () => {
    const d = daemon(WAITING);
    expect((await sessionCollectionState(input({ env: SESSION_PROXY_ENV }), d)).state).toBe('collected');
    expect(d.agentSessionId).not.toHaveBeenCalled();
    expect(d.daemonSessionLine).not.toHaveBeenCalled();
  });
  it('machine scope never reads the daemon', async () => {
    const d = daemon(WAITING);
    expect((await sessionCollectionState(input({ env: SUBSCRIPTION_ENV, sessionId: undefined }), d)).state).toBe('collected');
    expect(d.daemonSessionLine).not.toHaveBeenCalled();
  });
});
