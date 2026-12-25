/**
 * The session reason-to-state table: first match wins, in table order.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOLD_REASONS, DELIVERY_LOSS_REASONS, type HoldReason } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-project.js';
import { ownerHoldMessage, ownerSignInReason, sessionState, type SessionFacts } from '../session-state.js';
import { shellArg } from '@/utils/hint.js';

const base: SessionFacts = { hasUnsent: true, project: 'proj' };
const CONNECT = 'codemie proxy connect';
const START = 'codemie proxy start';

describe('sessionState', () => {
  describe('owner of a held batch (EPMCDME-18451)', () => {
    const OWNER = 'u1@example.test';

    it('stored segment with a stored owner: sign-in command, an action naming the owner and the retention, and the owner', () => {
      const v = sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: 'https://x.example', storedOwner: OWNER, heldRetentionMs: 86_400_000 });
      expect(v).toEqual({
        state: 'waiting_login',
        command: 'codemie profile login --url https://x.example',
        action: `held for ${OWNER}: sign in as ${OWNER}; dropped 24h after it was held otherwise`,
        owner: OWNER,
      });
    });

    it('stored segment with a stored owner and an address the shell cannot take: both prose actions, joined', () => {
      const url = 'https://x.example/%USERNAME%';
      const v = sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: url, storedOwner: OWNER });
      if (shellArg(url) !== undefined) return; // this platform's shell takes it: covered above
      expect(v.action).toBe(`sign in at ${url} with codemie profile login --url and that address; held for ${OWNER}: sign in as ${OWNER}; dropped 24h after it was held otherwise`);
    });

    it('earlier destination with the held owner, a Claude agent and a profile: the connect command for that agent and profile', () => {
      const v = sessionState({
        ...base, pending: { binding: 'earlier_destination' }, heldRetentionMs: 86_400_000,
        heldOwner: OWNER, heldAgentName: 'claude-code-otlp', heldProfile: 'p1',
      });
      expect(v).toEqual({
        state: 'not_sent',
        reason: 'earlier_destination',
        command: 'codemie proxy connect --claude-otlp --profile p1',
        action: `held for ${OWNER}: sign in as ${OWNER} and run the command, or it is deleted 24h after it was held`,
        owner: OWNER,
      });
    });

    it('earlier destination: a Copilot agent gives --copilot-otlp; an unknown agent no flag', () => {
      const cmd = (heldAgentName?: string, heldProfile?: string) =>
        sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldOwner: OWNER, heldAgentName, heldProfile }).command;
      expect(cmd('copilot-cli-otlp', 'p1')).toBe('codemie proxy connect --copilot-otlp --profile p1');
      expect(cmd('something-else', 'p1')).toBe('codemie proxy connect --profile p1');
      if (shellArg('my profile') !== undefined) {
        expect(cmd(undefined, 'my profile')).toBe(`codemie proxy connect --profile ${shellArg('my profile')}`);
      }
    });

    it('earlier destination with no checked profile: no command (without --profile connect keeps the stored destination), the account and environment in prose', () => {
      const v = sessionState({
        ...base, pending: { binding: 'earlier_destination' }, heldOwner: OWNER, heldAgentName: 'copilot-chat-otlp', heldEnvironment: 'https://e1.example/code-assistant-api',
      });
      expect(v).toEqual({
        state: 'not_sent',
        reason: 'earlier_destination',
        action: `held for ${OWNER} on https://e1.example/code-assistant-api: sign in as ${OWNER} and run codemie proxy connect --copilot-otlp --profile with a profile signed in to https://e1.example/code-assistant-api, or it is deleted 24h after it was held`,
        owner: OWNER,
      });
    });

    it('earlier destination with a checked profile the shell cannot take: no command, the profile named in prose', () => {
      const profile = 'p%USERNAME%';
      if (shellArg(profile) !== undefined) return; // this platform's shell takes it: the command case is covered above
      const v = sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldOwner: OWNER, heldProfile: profile });
      expect(v.command).toBeUndefined();
      expect(v.action).toBe(`held for ${OWNER}: sign in as ${OWNER} and run codemie proxy connect --profile with profile ${profile}, or it is deleted 24h after it was held`);
    });

    it('another destination the record names: the held owner is named', () => {
      const v = sessionState({ ...base, pending: { binding: 'other_destination' }, otherLoginUrl: 'https://o.example', heldOwner: OWNER });
      expect(v).toEqual({
        state: 'not_sent',
        reason: 'other_destination',
        command: 'codemie profile login --url https://o.example',
        action: `held for ${OWNER}, another destination's owner: a running CodeMie launch of it sends it once signed in as ${OWNER}; the current background destination cannot, unless that destination is restored (sign in as ${OWNER} and run codemie proxy connect --profile with a profile signed in to that environment); deleted 24h after it was held otherwise`,
        owner: OWNER,
      });
    });

    it('another destination with a checked profile: the restore step names the connect command for it', () => {
      const v = sessionState({
        ...base, pending: { binding: 'other_destination' }, otherLoginUrl: 'https://o.example', heldOwner: OWNER, heldAgentName: 'claude-code-otlp', heldProfile: 'p1',
      });
      expect(v.command).toBe('codemie profile login --url https://o.example');
      expect(v.action).toContain(`unless that destination is restored (sign in as ${OWNER} and run codemie proxy connect --claude-otlp --profile p1)`);
    });

    it('held with no destination while one is stored and its login is not signed in: the owner\'s sign-in, like the stored segment', () => {
      expect(
        sessionState({ ...base, pending: { binding: 'no_destination' }, storedLoginUrl: 'https://x.example', storedOwner: OWNER, storedLoginSignedIn: false })
      ).toEqual({
        state: 'waiting_login',
        command: 'codemie profile login --url https://x.example',
        action: `held for ${OWNER}: sign in as ${OWNER}; dropped 24h after it was held otherwise`,
        owner: OWNER,
      });
    });

    it('held with no destination while the owner is already signed in: proxy start starts the proxy that sends it, named for the owner', () => {
      // Not `proxy connect`: without a target flag it only lists the targets and starts nothing.
      const expected = {
        state: 'waiting_login',
        command: START,
        action: `held for ${OWNER}: the proxy sends it once it runs on ${OWNER}'s login; the command starts it, and it is deleted 24h after it was held otherwise`,
        owner: OWNER,
      };
      const facts = { ...base, pending: { binding: 'no_destination' as const }, storedLoginUrl: 'https://x.example', storedOwner: OWNER };
      expect(sessionState({ ...facts, storedLoginSignedIn: true })).toEqual(expected);
      // Not checked (a single session's line): start, never a sign-in that would leave a stopped proxy stopped.
      expect(sessionState(facts)).toEqual(expected);
      expect(sessionState({ ...facts, storedOwner: undefined, storedLoginSignedIn: true })).toEqual({ state: 'waiting_login', command: START });
    });

    it("held under the destination owner's own login: proxy start, named for the owner, while that login is still signed in", () => {
      const facts = { ...base, pending: { binding: 'other' as const }, heldOwner: OWNER, storedOwner: OWNER.toUpperCase() };
      const expected = {
        state: 'waiting_login',
        command: START,
        action: `held for ${OWNER}'s login that started it: the proxy sends it while that login is still signed in, a new sign-in does not; the command starts it, and it is deleted 24h after it was held otherwise`,
        owner: OWNER,
      };
      expect(sessionState(facts)).toEqual(expected);
      expect(sessionState({ ...facts, storedLoginSignedIn: true })).toEqual(expected);
    });

    it("held under the destination owner's own login once no login of it is signed in: not waiting for a sign-in, which cannot release it", () => {
      expect(sessionState({ ...base, pending: { binding: 'other' }, heldOwner: OWNER, storedOwner: OWNER, storedLoginSignedIn: false })).toEqual({
        state: 'not_sent',
        reason: 'earlier_login',
        action: `held for ${OWNER}'s login that started it, which is no longer signed in: a new sign-in does not send it; deleted 24h after it was held`,
        owner: OWNER,
      });
    });

    it("a batch held under an earlier account's login: not waiting for connect, which cannot release it", () => {
      const v = sessionState({ ...base, pending: { binding: 'other' }, heldOwner: OWNER, storedOwner: 'u2@example.test' });
      expect(v).toEqual({
        state: 'not_sent',
        reason: 'earlier_login',
        action: `held for ${OWNER}'s login: only a proxy running on that login sends it, not the current destination's; deleted 24h after it was held otherwise`,
        owner: OWNER,
      });
      // No stored destination: still waiting for connect.
      expect(sessionState({ ...base, pending: { binding: 'other' }, heldOwner: OWNER })).toEqual({ state: 'waiting_login', command: CONNECT });
    });

    it('without an owner the texts are unchanged', () => {
      expect(sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: 'https://x.example' })).toEqual({
        state: 'waiting_login', command: 'codemie profile login --url https://x.example',
      });
      expect(sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldAgentName: 'claude-code-otlp', heldProfile: 'p1' })).toEqual({
        state: 'not_sent',
        reason: 'earlier_destination',
        action: "held for an earlier account or destination: the current destination cannot send it; deleted 24h after it was held unless that account's destination is restored",
      });
    });

    it('the shared owner texts', () => {
      const env = 'https://e.example';
      expect(ownerHoldMessage(OWNER, env)).toBe(`no login for environment ${env} is signed in as ${OWNER}, the destination's owner, so they wait for ${OWNER}'s sign-in and are dropped 24h after they were held`);
      expect(ownerHoldMessage(OWNER, env, 90 * 60_000)).toContain('dropped 90m after they were held');
      expect(ownerSignInReason(OWNER)).toBe(`sign in as ${OWNER}`);
    });
  });

  it('pending, no destination saved: waiting for login, connect', () => {
    expect(sessionState({ ...base, pending: { binding: 'no_destination' } })).toEqual({ state: 'waiting_login', command: CONNECT });
  });

  it('pending, stored segment: login with the stored url', () => {
    expect(sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: 'https://x.example' })).toEqual({
      state: 'waiting_login',
      command: 'codemie profile login --url https://x.example',
    });
  });

  it('pending, stored segment without a stored url falls back to connect', () => {
    expect(sessionState({ ...base, pending: { binding: 'stored_segment' } }).command).toBe(CONNECT);
  });

  it('pending, any other binding: connect', () => {
    expect(sessionState({ ...base, pending: { binding: 'other' } })).toEqual({ state: 'waiting_login', command: CONNECT });
  });

  it('pending, earlier destination: not sent, a prose action naming the retention window and no command', () => {
    const v = sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldRetentionMs: 86_400_000, storedLoginUrl: 'https://x.example' });
    expect(v).toMatchObject({ state: 'not_sent', reason: 'earlier_destination' });
    expect(v.command).toBeUndefined();
    expect(v.action).toContain('earlier account or destination');
    expect(v.action).toContain('24h');
    expect(v.action).toContain('restored');
  });

  it('pending, earlier destination: a retention that is not whole hours reads in minutes', () => {
    const v = sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldRetentionMs: 90 * 60_000 });
    expect(v.action).toContain('90m');
  });

  it('pending, earlier destination: a fractional-minute retention reads to one decimal, under a minute in seconds', () => {
    const at = (ms: number) => sessionState({ ...base, pending: { binding: 'earlier_destination' }, heldRetentionMs: ms }).action;
    expect(at(1.5 * 60_000)).toContain('deleted 1.5m after');
    expect(at(0.25 * 60_000)).toContain('deleted 15s after');
  });

  it('pending, stored segment: a login address with a space or shell metacharacter is quoted as one word', () => {
    const v = sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: "https://x.example/a b;c'd" });
    // Quoted for this platform's shell; the quoting itself is covered in hint.test.ts.
    expect(v.command).toBe(`codemie profile login --url ${shellArg("https://x.example/a b;c'd")}`);
    expect(v.command).not.toBe("codemie profile login --url https://x.example/a b;c'd");
  });

  it('pending, other destination: not sent, that environment\'s sign-in with when it works, on every surface', () => {
    const v = sessionState({ ...base, pending: { binding: 'other_destination' }, otherLoginUrl: 'https://o.example', heldRetentionMs: 86_400_000 });
    expect(v).toMatchObject({ state: 'not_sent', reason: 'other_destination', command: 'codemie profile login --url https://o.example' });
    expect(v.action).toContain('a running CodeMie launch of it sends it once signed in as its owner');
    expect(v.action).toContain('the current background destination cannot, unless that destination is restored');
    expect(v.action).toContain('deleted 24h after it was held otherwise');
    expect(v.doctorDetail).toBeUndefined();
  });

  describe('on Windows', () => {
    const platform = process.platform;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
    });

    it('a login address the shell would change is named in prose, with no command', () => {
      const v = sessionState({ ...base, pending: { binding: 'stored_segment' }, storedLoginUrl: 'https://x.example/%USERNAME%' });
      expect(v.state).toBe('waiting_login');
      expect(v.command).toBeUndefined();
      expect(v.action).toBe('sign in at https://x.example/%USERNAME% with codemie profile login --url and that address');
    });

    it('another destination with such an address keeps the explanation after the prose sign-in', () => {
      const v = sessionState({ ...base, pending: { binding: 'other_destination' }, otherLoginUrl: 'https://o.example/$x', heldRetentionMs: 86_400_000 });
      expect(v.command).toBeUndefined();
      expect(v.action).toContain('sign in at https://o.example/$x with codemie profile login --url and that address; held for another destination');
    });
  });

  it('pending, other destination without a login address reads as an earlier destination', () => {
    const v = sessionState({ ...base, pending: { binding: 'other_destination' }, heldRetentionMs: 86_400_000 });
    expect(v).toMatchObject({ state: 'not_sent', reason: 'earlier_destination' });
    expect(v.command).toBeUndefined();
  });

  it('pending, other binding keeps connect and carries no action', () => {
    const v = sessionState({ ...base, pending: { binding: 'other' }, heldRetentionMs: 86_400_000 });
    expect(v).toEqual({ state: 'waiting_login', command: CONNECT });
  });

  it('pending beats a hold', () => {
    const v = sessionState({ ...base, pending: { binding: 'other' }, holdReason: 'work_consent_required' });
    expect(v.state).toBe('waiting_login');
  });

  it('work_consent_required: waiting for consent; the command carries the resend step, for status and doctor alike', () => {
    const v = sessionState({ ...base, holdReason: 'work_consent_required' });
    expect(v.state).toBe('waiting_consent');
    expect(v.reason).toBe('work_consent_required');
    expect(v.command).toBe('codemie proxy analytics consent grant, then codemie proxy analytics resend once a yes stands');
    expect(v.doctorDetail).toBeUndefined();
  });

  it('a hold or failure reason this build does not know: not sent yet with that reason, never a throw', () => {
    expect(sessionState({ ...base, holdReason: 'future_hold' as never })).toEqual({ state: 'not_sent', reason: 'future_hold', doctorDetail: 'future_hold' });
    expect(sessionState({ ...base, failure: { reason: 'future_failure' as never } })).toMatchObject({ state: 'not_sent', reason: 'future_failure' });
  });

  it('a retry time outside the date range names only the reason', () => {
    expect(sessionState({ ...base, failure: { reason: 'delivery_failed', nextAt: 1e20 } }).doctorDetail).toBe('delivery_failed');
  });

  it.each(['contract_unsupported', 'consent_invalid', 'requires_session', 'response_unverified'] as const)(
    'publication_stopped with %s: rejected by backend',
    (stopCode) => {
      expect(sessionState({ ...base, holdReason: 'publication_stopped', stopCode })).toEqual({ state: 'rejected', reason: stopCode });
    },
  );

  it('publication_stopped with another code: not sent yet, doctor names the code', () => {
    expect(sessionState({ ...base, holdReason: 'publication_stopped', stopCode: 'collection_disabled' })).toEqual({
      state: 'not_sent',
      reason: 'collection_disabled',
      doctorDetail: 'collection_disabled',
    });
  });

  it('publication_stopped with an unreadable marker: not sent yet', () => {
    expect(sessionState({ ...base, holdReason: 'publication_stopped' })).toEqual({
      state: 'not_sent',
      reason: 'publication_stopped',
      doctorDetail: 'publication_stopped',
    });
  });

  it('analytics_endpoint_mismatch: not sent yet, doctor says restart', () => {
    expect(sessionState({ ...base, holdReason: 'analytics_endpoint_mismatch' })).toEqual({
      state: 'not_sent',
      reason: 'analytics_endpoint_mismatch',
      doctorDetail: 'codemie proxy restart',
    });
  });

  const plain: HoldReason[] = HOLD_REASONS.filter(
    (r) => !['work_consent_required', 'publication_stopped', 'analytics_endpoint_mismatch'].includes(r),
  );
  it.each(plain)('hold %s: not sent yet, doctor names the reason', (holdReason) => {
    expect(sessionState({ ...base, holdReason })).toEqual({ state: 'not_sent', reason: holdReason, doctorDetail: holdReason });
  });

  it('every hold reason has a state', () => {
    for (const holdReason of HOLD_REASONS) expect(sessionState({ ...base, holdReason }).state).not.toBeNull();
  });

  it('a hold beats endingDiscard', () => {
    const v = sessionState({ ...base, holdReason: 'stamp_pending', endingDiscardReason: 'gone' });
    expect(v.state).toBe('not_sent');
  });

  it('endingDiscard: rejected with the backend text', () => {
    expect(sessionState({ ...base, endingDiscardReason: 'bad payload' })).toEqual({ state: 'rejected', reason: 'bad payload' });
  });

  it('delivery_rejected: rejected with the http code', () => {
    expect(sessionState({ ...base, failure: { reason: 'delivery_rejected', detail: '422' } })).toEqual({ state: 'rejected', reason: '422' });
  });

  it('delivery_rejected without detail falls back to the reason', () => {
    expect(sessionState({ ...base, failure: { reason: 'delivery_rejected' } }).reason).toBe('delivery_rejected');
  });

  it.each(DELIVERY_LOSS_REASONS.filter((r) => r !== 'delivery_rejected'))('failure %s: not sent yet with next retry', (reason) => {
    const v = sessionState({ ...base, failure: { reason, nextAt: Date.UTC(2026, 11, 2, 10, 0, 0) } });
    expect(v.state).toBe('not_sent');
    expect(v.reason).toBe(reason);
    expect(v.doctorDetail).toBe(`${reason}; next retry 2026-12-02T10:00:00.000Z`);
  });

  it('failure without nextAt names only the reason', () => {
    expect(sessionState({ ...base, failure: { reason: 'delivery_failed' } }).doctorDetail).toBe('delivery_failed');
  });

  it('unsent data, none of the above: not sent yet, nothing else', () => {
    expect(sessionState(base)).toEqual({ state: 'not_sent' });
  });

  it('nothing unsent: no state', () => {
    expect(sessionState({ hasUnsent: false, project: null })).toEqual({ state: null });
  });
});
