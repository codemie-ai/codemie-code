import { describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import { buildTarget, encodeSegment, graphPath, parseGraphGetPath, validateNextLink } from '../graph/target.js';

const real = resolveMsgraphEnv({}, false);
const fake = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:4010' }, false);

function invalid(fn: () => unknown): MsgraphError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MsgraphError);
    return error as MsgraphError;
  }
  throw new Error('expected a MsgraphError');
}

describe('graph get path rule (AC13, AC24)', () => {
  it.each([
    ['me/messages', 'no leading slash'],
    ['//evil.com/x', 'double slash'],
    ['/me/../../admin', 'dot dot'],
    ['/me\\messages', 'backslash'],
    ['/me/%2e%2e/x', '%2e'],
    ['/me/%2E/x', '%2E upper'],
    ['/me/a%2fb', '%2f'],
    ['/me/a%2Fb', '%2F upper'],
    ['/me/a%5cb', '%5c'],
    ['/me/a%5Cb', '%5C upper'],
    ['https://evil.com/x', 'absolute url'],
    ['', 'empty'],
  ])('refuses %s (%s)', (path) => {
    const error = invalid(() => parseGraphGetPath(real, path));
    expect(error.code).toBe('invalid_input');
    expect(error.exitCode).toBe(1);
  });

  it('accepts a plain path with a query and keeps the origin', () => {
    const url = parseGraphGetPath(real, '/me/messages?$top=3');
    expect(url.origin).toBe('https://graph.microsoft.com');
    expect(url.pathname).toBe('/v1.0/me/messages');
    expect(url.searchParams.get('$top')).toBe('3');
  });
});

describe('request target builder', () => {
  it('encodes every segment and appends the query', () => {
    const url = buildTarget(real, graphPath`/me/messages/${'a/b c'}`, { $top: 5, $select: 'id,subject', skip: undefined });
    expect(url.pathname).toBe('/v1.0/me/messages/a%2Fb%20c');
    expect(url.searchParams.get('$top')).toBe('5');
    expect(url.searchParams.has('skip')).toBe(false);
  });

  it('refuses empty and dot-only segments, which the URL parser would collapse (CR-016)', () => {
    for (const bad of ['', '.', '..', '...']) expect(invalid(() => encodeSegment(bad)).code).toBe('invalid_input');
    expect(encodeSegment('a/b?c#d')).toBe('a%2Fb%3Fc%23d');
    expect(encodeSegment('a.b')).toBe('a.b');
    // `mail read ..` must not turn /me/messages/.. into a request for /me/.
    expect(invalid(() => buildTarget(real, graphPath`/me/messages/${'..'}`)).code).toBe('invalid_input');
  });

  it('refuses a path that would leave the version prefix', () => {
    expect(invalid(() => buildTarget(real, '/../../x')).code).toBe('invalid_input');
    expect(invalid(() => buildTarget(real, '/me?x=1')).code).toBe('invalid_input');
    expect(invalid(() => buildTarget(real, '//evil.com/x')).code).toBe('invalid_input');
  });

  it('uses beta only on request and the fake origin under the switch', () => {
    expect(buildTarget(real, '/me', {}, 'beta').pathname).toBe('/beta/me');
    expect(buildTarget(fake, '/me').origin).toBe('http://127.0.0.1:4010');
  });
});

describe('nextLink validation (AC25)', () => {
  it('accepts a Graph link and returns it on the allowed origin', () => {
    const url = validateNextLink(real, 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc');
    expect(url.href).toBe('https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc');
  });

  it('rewrites a Graph link to the fake origin under the switch', () => {
    const url = validateNextLink(fake, 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc');
    expect(url.origin).toBe('http://127.0.0.1:4010');
    expect(url.pathname).toBe('/v1.0/me/messages');
  });

  it.each([
    'https://evil.example/v1.0/me/messages',
    'http://graph.microsoft.com/v1.0/me',
    'https://graph.microsoft.com.evil.example/v1.0/me',
    'https://user@evil.example/v1.0/me',
    'https://graph.microsoft.com/other/me',
    'not a url',
  ])('never follows %s', (link) => {
    expect(invalid(() => validateNextLink(real, link)).code).toBe('invalid_input');
  });
});
