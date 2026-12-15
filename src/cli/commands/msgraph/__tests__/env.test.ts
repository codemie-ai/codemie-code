/**
 * resolveMsgraphEnv: the one place the msgraph family reads its environment (AC29, AC30).
 * @group unit
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_CLIENT_ID, resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';

const FAKE = 'CODEMIE_MSGRAPH_TEST_GRAPH';
const HEADLESS = 'CODEMIE_MSGRAPH_HEADLESS';

describe('resolveMsgraphEnv', () => {
  it('uses the real Graph, default client and tenant when nothing is set', () => {
    const env = resolveMsgraphEnv({}, true);
    expect(env.graphOrigin).toBe('https://graph.microsoft.com');
    expect(env.graphV1).toBe('https://graph.microsoft.com/v1.0');
    expect(env.graphBeta).toBe('https://graph.microsoft.com/beta');
    expect(env.allowedHosts).toEqual(['graph.microsoft.com']);
    expect(env.loginAllowed).toBe(true);
    expect(env.clientId).toBe(DEFAULT_CLIENT_ID);
    expect(env.tenant).toBe('common');
    expect(env.headless).toBe(false);
    expect(env.canPrompt).toBe(true);
    expect(env.requestTimeoutMs).toBe(60_000);
    expect(env.totalTimeoutMs).toBe(100_000);
    expect(env.transferTimeoutMs).toBe(570_000);
  });

  it('returns a frozen object', () => {
    const env = resolveMsgraphEnv({}, false);
    expect(Object.isFrozen(env)).toBe(true);
    expect(Object.isFrozen(env.allowedHosts)).toBe(true);
    expect(env.canPrompt).toBe(false);
  });

  it('reads client id, tenant and timeouts from their variables', () => {
    const env = resolveMsgraphEnv(
      {
        CODEMIE_MSGRAPH_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
        CODEMIE_MSGRAPH_TENANT: 'contoso.onmicrosoft.com',
        MSGRAPH_REQUEST_TIMEOUT_MS: '5000',
        MSGRAPH_TOTAL_TIMEOUT_MS: '9000',
        MSGRAPH_TRANSFER_TIMEOUT_MS: '12000',
      },
      false
    );
    expect(env.clientId).toBe('11111111-2222-3333-4444-555555555555');
    expect(env.tenant).toBe('contoso.onmicrosoft.com');
    expect(env.requestTimeoutMs).toBe(5000);
    expect(env.totalTimeoutMs).toBe(9000);
    expect(env.transferTimeoutMs).toBe(12000);
  });

  it('refuses a tenant that could change the login URL path', () => {
    expect(() => resolveMsgraphEnv({ CODEMIE_MSGRAPH_TENANT: 'common/../x' }, false)).toThrow(MsgraphError);
  });

  describe('fake Graph switch (AC29)', () => {
    it.each([
      ['http://127.0.0.1:8080', 'http://127.0.0.1:8080', '127.0.0.1:8080'],
      ['http://[::1]:9090', 'http://[::1]:9090', '[::1]:9090'],
      ['http://localhost:3000/', 'http://localhost:3000', 'localhost:3000'],
    ])('accepts %s and sends every request there', (value, origin, host) => {
      const env = resolveMsgraphEnv({ [FAKE]: value }, false);
      expect(env.graphOrigin).toBe(origin);
      expect(env.graphV1).toBe(`${origin}/v1.0`);
      expect(env.graphBeta).toBe(`${origin}/beta`);
      expect(env.allowedHosts).toEqual([host]);
      expect(env.loginAllowed).toBe(false);
    });

    it.each([
      ['a look-alike host', 'http://127.0.0.1.example.com'],
      ['credentials that hide the real host', 'http://127.0.0.1@evil.com'],
      ['an https origin', 'https://127.0.0.1:8080'],
      ['credentials on a loopback host', 'http://user:pw@127.0.0.1:8080'],
      ['a username only', 'http://user@127.0.0.1:8080'],
      ['a path', 'http://127.0.0.1:8080/v1.0'],
      ['a query', 'http://127.0.0.1:8080/?a=1'],
      ['a fragment', 'http://127.0.0.1:8080/#x'],
      ['a non-loopback address', 'http://10.0.0.1:8080'],
      ['the real Graph', 'http://graph.microsoft.com'],
      ['a value that is not a URL', 'not a url'],
    ])('refuses %s before any request', (_label, value) => {
      let thrown: unknown;
      try {
        resolveMsgraphEnv({ [FAKE]: value }, false);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MsgraphError);
      expect(thrown).toMatchObject({ code: 'invalid_input', exitCode: 1 });
    });

    it('treats an empty value as unset', () => {
      expect(resolveMsgraphEnv({ [FAKE]: '' }, false).loginAllowed).toBe(true);
    });
  });

  describe('headless (AC30)', () => {
    it.each(['1', 'true', 'yes', 'on'])('%s is headless', (value) => {
      expect(resolveMsgraphEnv({ [HEADLESS]: value }, false).headless).toBe(true);
    });

    it('CODEMIE_NO_PROMPTS=1 alone is headless (CR-012)', () => {
      expect(resolveMsgraphEnv({ CODEMIE_NO_PROMPTS: '1' }, false).headless).toBe(true);
      expect(resolveMsgraphEnv({ CODEMIE_NO_PROMPTS: '0' }, false).headless).toBe(false);
    });

    it.each([undefined, '', '0', 'false'])('%s is not headless', (value) => {
      expect(resolveMsgraphEnv({ [HEADLESS]: value }, false).headless).toBe(false);
    });
  });
});
