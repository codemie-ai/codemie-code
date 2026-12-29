import { describe, expect, it, vi } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import {
  declareCommand,
  decodePageToken,
  emitList,
  encodePageToken,
  errorDocument,
  fmtLocal,
  pageTop,
  processSink,
  registerShaper,
  resolveListFlags,
  resolveListTarget,
  type OutputSink,
} from '../output.js';

function sink(): OutputSink & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, writeOut: (s) => void out.push(s), writeErr: (s) => void err.push(s) };
}

const env = resolveMsgraphEnv({}, false);

registerShaper('thing', {
  fields: ['id', 'name', 'at'],
  shape: (raw) => {
    const r = raw as { id: string; name: string; at: string; secret?: string };
    return { id: r.id, name: r.name, at: r.at };
  },
  line: (item) => `${String(item.id)}  ${String(item.name)}`,
});
declareCommand({ command: 'thing list', shaper: 'thing', defaultLimit: 10, hardCap: 200, scopes: ['Mail.Read'] });

const raw = (n: number): Array<{ id: string; name: string; at: string; secret: string }> =>
  Array.from({ length: n }, (_v, i) => ({ id: `i${i}`, name: `n${i}`, at: '2025-01-01T00:00:00Z', secret: 'raw' }));

function thrown(fn: () => unknown): MsgraphError {
  try {
    fn();
  } catch (error) {
    return error as MsgraphError;
  }
  throw new Error('expected throw');
}

describe('list output (AC8)', () => {
  it('prints one line per item and a footer when cut', () => {
    const s = sink();
    emitList({ command: 'thing list', items: raw(12), flags: resolveListFlags('thing list', {}), total: 12 }, s);
    const text = s.out.join('');
    expect(text.split('\n').filter((l) => l.startsWith('i'))).toHaveLength(10);
    expect(text).toContain('(10 of 12 — use --limit / --page)');
  });

  it('says "more" when the total is unknown and prints the page token', () => {
    const s = sink();
    emitList({ command: 'thing list', items: raw(3), flags: resolveListFlags('thing list', { limit: '3' }), nextToken: 'TOK' }, s);
    const text = s.out.join('');
    expect(text).toContain('(3 of more — use --limit / --page)');
    expect(text).toContain('TOK');
  });

  it('prints no footer when nothing is cut', () => {
    const s = sink();
    emitList({ command: 'thing list', items: raw(2), flags: resolveListFlags('thing list', {}) }, s);
    expect(s.out.join('')).not.toContain('use --limit');
  });

  it('clamps --limit to the hard cap and --all uses it', () => {
    expect(resolveListFlags('thing list', { limit: '9999' }).limit).toBe(200);
    expect(resolveListFlags('thing list', { all: true }).limit).toBe(200);
    expect(thrown(() => resolveListFlags('thing list', { limit: 'abc' })).code).toBe('invalid_input');
  });

  it('--json is compact, shaped and carries next', () => {
    const s = sink();
    emitList({ command: 'thing list', items: raw(2), flags: resolveListFlags('thing list', { json: true }), nextToken: 'T' }, s);
    const out = s.out.join('');
    expect(out.trim().split('\n')).toHaveLength(1);
    const doc = JSON.parse(out);
    expect(doc.items[0]).toEqual({ id: 'i0', name: 'n0', at: '2025-01-01T00:00:00Z' });
    expect(doc.next).toBe('T');
    expect(out).not.toContain('secret');
  });
});

describe('--fields (AC10)', () => {
  it('keeps only the listed fields', () => {
    const s = sink();
    emitList({ command: 'thing list', items: raw(1), flags: resolveListFlags('thing list', { json: true, fields: 'id, name' }) }, s);
    expect(JSON.parse(s.out.join('')).items[0]).toEqual({ id: 'i0', name: 'n0' });
  });

  it('exits 1 listing the valid fields for an unknown one', () => {
    const error = thrown(() => resolveListFlags('thing list', { json: true, fields: 'id,bogus' }));
    expect(error.code).toBe('invalid_input');
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain('bogus');
    expect(error.message).toContain('id, name, at');
  });
});

describe('page size', () => {
  it('splits a limit evenly over the fewest pages, so the last page ends on the limit', () => {
    expect(pageTop(10, 100)).toBe('10');
    expect(pageTop(100, 100)).toBe('100');
    expect(pageTop(150, 100)).toBe('75');
    expect(pageTop(200, 100)).toBe('100');
    expect(pageTop(120, 50)).toBe('40');
    expect(pageTop(400, 50)).toBe('50');
  });
});

describe('terminal output', () => {
  it('drops control characters from text written by others, keeping tabs and newlines', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      processSink.writeOut('a\u001b]8;;https://evil\u0007Invoice\u001b]8;;\u0007\t\u001b[2Jb\u009b31m\n');
      processSink.writeErr('x\u001b[31my\n');
      expect(out).toHaveBeenCalledWith('a]8;;https://evilInvoice]8;;\t[2Jb31m\n');
      expect(err).toHaveBeenCalledWith('x[31my\n');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

describe('--page token (AC25)', () => {
  const token = encodePageToken('thing list', 'v1.0', '/me/messages', '$skiptoken=abc');

  it('round-trips for the issuing command and rebuilds through the target builder', () => {
    const url = resolveListTarget(env, 'thing list', token, () => {
      throw new Error('first page must not be built');
    });
    expect(url.href).toBe('https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc');
  });

  it('uses the first-page builder without a token', () => {
    expect(resolveListTarget(env, 'thing list', undefined, () => new URL('https://graph.microsoft.com/v1.0/me')).pathname).toBe('/v1.0/me');
  });

  it('rejects a token issued by another command', () => {
    expect(thrown(() => decodePageToken('other list', token)).code).toBe('invalid_input');
  });

  it.each([
    ['garbage', '%%%'],
    ['not json', Buffer.from('xx').toString('base64url')],
    ['wrong shape', Buffer.from(JSON.stringify({ c: 'thing list' })).toString('base64url')],
  ])('rejects a %s token', (_name, bad) => {
    expect(thrown(() => decodePageToken('thing list', bad)).code).toBe('invalid_input');
  });

  it('rejects a forged path that tries to leave Graph', () => {
    for (const p of ['//evil.com/x', '/../x', 'https://evil.com/x', '/me?x=1']) {
      const forged = Buffer.from(JSON.stringify({ c: 'thing list', v: 'v1.0', p, q: '' })).toString('base64url');
      expect(thrown(() => resolveListTarget(env, 'thing list', forged, () => new URL('https://graph.microsoft.com/v1.0/me'))).code).toBe('invalid_input');
    }
  });
});

describe('errors and times', () => {
  it('builds the contract error document', () => {
    const doc = errorDocument(new MsgraphError('write_refused', 'no', { hint: 'use a draft' }));
    expect(doc).toEqual({ status: 'error', error: { code: 'write_refused', message: 'no', hint: 'use a draft' } });
  });

  it('flags an unknown outcome in the error document', () => {
    const doc = errorDocument(new MsgraphError('graph_error', 'x', { outcomeUnknown: true }));
    expect(doc.error.outcome_unknown).toBe(true);
  });

  it('formats a local time with a zone label', () => {
    expect(fmtLocal('2025-03-04T10:15:00Z')).toMatch(/^2025-03-0[3-5] \d\d:\d\d \S+/);
    expect(fmtLocal(undefined)).toBe('N/A');
  });
});
