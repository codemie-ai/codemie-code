/**
 * Scope set and the scp-based scope check (AC7).
 * @group unit
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_SCOPES, SCOPE_STRING, decodeJwtPayload, ensureScopes, grantedScopes } from '../auth/scopes.js';
import { MsgraphError } from '../errors.js';
import { makeJwt } from './test-utils.js';

describe('scope set', () => {
  it('keeps the 24 delegated scopes the former skill script requested', () => {
    expect(DEFAULT_SCOPES).toHaveLength(24);
    expect(DEFAULT_SCOPES).toContain('offline_access');
    expect(DEFAULT_SCOPES).toContain('Group.Read.All');
    expect(SCOPE_STRING).toBe(DEFAULT_SCOPES.join(' '));
  });
});

describe('decodeJwtPayload / grantedScopes', () => {
  it('reads the scp claim', () => {
    expect(grantedScopes(makeJwt({ scp: 'Mail.Read Chat.Read' }))).toEqual(['Mail.Read', 'Chat.Read']);
  });

  it.each([
    ['a token that is not a JWT', 'opaque-token'],
    ['a payload that is not JSON', 'a.bm90IGpzb24.c'],
    ['a payload without scp', makeJwt({ upn: 'a@b.c' })],
    ['an scp that is not a string', makeJwt({ scp: ['Mail.Read'] })],
    ['an empty scp', makeJwt({ scp: '' })],
  ])('gives null for %s', (_label, token) => {
    expect(grantedScopes(token)).toBeNull();
  });

  it('decodes a payload and gives null for garbage', () => {
    expect(decodeJwtPayload(makeJwt({ upn: 'a@b.c' }))).toMatchObject({ upn: 'a@b.c' });
    expect(decodeJwtPayload('nope')).toBeNull();
  });
});

describe('ensureScopes', () => {
  it('passes when every needed scope is granted, ignoring case', () => {
    expect(() => ensureScopes(makeJwt({ scp: 'mail.read Chat.Read' }), ['Mail.Read', 'Chat.Read'])).not.toThrow();
  });

  it('names the missing scope with the admin hint, exit 2 (AC7)', () => {
    let thrown: unknown;
    try {
      ensureScopes(makeJwt({ scp: 'Mail.Read' }), ['Mail.Read', 'Chat.Read']);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MsgraphError);
    expect(thrown).toMatchObject({ code: 'scope_not_granted', exitCode: 2 });
    expect((thrown as MsgraphError).message).toContain('Chat.Read');
    expect((thrown as MsgraphError).message).not.toContain('Mail.Read');
    expect((thrown as MsgraphError).hint).toMatch(/tenant admin must consent/);
  });

  it('accepts any one of a list of alternatives', () => {
    expect(() => ensureScopes(makeJwt({ scp: 'Mail.ReadWrite' }), [['Mail.Read', 'Mail.ReadWrite']])).not.toThrow();
    expect(() => ensureScopes(makeJwt({ scp: 'Chat.Read' }), [['Mail.Read', 'Mail.ReadWrite']])).toThrow(/Mail\.Read/);
  });

  it('skips the check when scp is unreadable (AC7)', () => {
    expect(() => ensureScopes('opaque-token', ['Chat.Read'])).not.toThrow();
    expect(() => ensureScopes(makeJwt({ upn: 'a@b.c' }), ['Chat.Read'])).not.toThrow();
  });
});
