/**
 * `--ingest-header "<Name>: <value>"`: parsing, validation and the merge into the client headers. The reasons name the
 * header, never its value.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { ingestHeaderNames, mergeIngestHeaders, parseIngestHeaders, validIngestHeaders } from '../ingest-headers.js';

const SECRET = 'Bearer s3cr3t-value';

describe('parseIngestHeaders', () => {
  it('parses "Name: value", splitting at the first colon and trimming the value', () => {
    expect(parseIngestHeaders([`Authorization:   ${SECRET} `, 'X-Trace: a:b:c'])).toEqual({
      ok: true,
      headers: { Authorization: SECRET, 'X-Trace': 'a:b:c' },
    });
  });

  it('accepts nothing given as no headers', () => {
    expect(parseIngestHeaders([])).toEqual({ ok: true, headers: {} });
  });

  it.each([
    ['no colon', `Authorization ${SECRET}`],
    ['an empty name', `: ${SECRET}`],
    ['a name with a space', `Auth orization: ${SECRET}`],
    ['a name with a non-token char', `Auth/orization: ${SECRET}`],
    ['a name with a non-ASCII char', `Autorización: ${SECRET}`],
    ['an empty value', 'Authorization:   '],
    ['a value with a line break', 'Authorization: a\r\nX-Evil: 1'],
    ['a value with a NUL', 'Authorization: a\u0000b'],
  ])('rejects %s without echoing the value', (_n, raw) => {
    const r = parseIngestHeaders([raw]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('--ingest-header');
    expect(r.reason).not.toContain('s3cr3t');
  });

  it.each(['Cookie', 'set-cookie', 'HOST', 'Content-Length', 'transfer-encoding', 'Content-Type', 'content-type'])('rejects the forbidden header %s', (name) => {
    const r = parseIngestHeaders([`${name}: x`]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(name);
  });

  it.each(['X-CodeMie-Client', 'x-codemie-project', 'X-CodeMie-Session-Id', 'X-CODEMIE-ROUTED-VIA-CODEMIE'])(
    'rejects reserved protocol/attribution header %s',
    (name) => {
      const r = parseIngestHeaders([`${name}: spoofed`]);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toContain(name);
        expect(r.reason).not.toContain('spoofed');
      }
    }
  );

  it('rejects the same header twice, whatever the case', () => {
    expect(parseIngestHeaders(['X-A: 1', 'x-a: 2']).ok).toBe(false);
  });
});

describe('validIngestHeaders (the stored form)', () => {
  it('accepts an object of valid names and values, and absence', () => {
    expect(validIngestHeaders({ Authorization: SECRET })).toBe(true);
    expect(validIngestHeaders({})).toBe(true);
  });

  it.each([
    ['an array', ['a']],
    ['null', null],
    ['a non-string value', { A: 1 }],
    ['a forbidden name', { Cookie: 'x' }],
    ['a lowercase content-type name', { 'content-type': 'text/plain' }],
    ['a reserved X-CodeMie-* name', { 'X-CodeMie-Client': 'spoofed' }],
    ['a lowercase reserved x-codemie-* name', { 'x-codemie-project': 'spoofed' }],
    ['a bad name', { 'A B': 'x' }],
    ['a blank value', { A: ' ' }],
    ['a line break', { A: 'a\nb' }],
    ['a name twice in another case', { A: '1', a: '2' }],
  ])('rejects %s', (_n, v) => {
    expect(validIngestHeaders(v)).toBe(false);
  });
});

describe('mergeIngestHeaders / ingestHeaderNames', () => {
  it('adds the headers to the client headers, replacing a client header of the same name in any case', () => {
    const merged = mergeIngestHeaders({ 'User-Agent': 'codemie-cli/1', 'X-CodeMie-Client': 'codemie-cli' }, { 'user-agent': 'x', Authorization: SECRET });
    expect(merged).toEqual({ 'X-CodeMie-Client': 'codemie-cli', 'user-agent': 'x', Authorization: SECRET });
  });

  it('is the base itself, as a copy, without headers', () => {
    const base = { A: '1' };
    const merged = mergeIngestHeaders(base, undefined);
    expect(merged).toEqual(base);
    expect(merged).not.toBe(base);
  });

  it('names the headers and never their values', () => {
    expect(ingestHeaderNames({ Authorization: SECRET, 'X-A': '1' })).toEqual(['Authorization', 'X-A']);
    expect(ingestHeaderNames(undefined)).toEqual([]);
  });
});
