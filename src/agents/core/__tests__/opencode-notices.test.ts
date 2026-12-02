import { describe, it, expect, vi, afterEach } from 'vitest';
import { emitNotices, sanitizeForNotice } from '../opencode-notices.js';
import { logger } from '../../../utils/logger.js';

afterEach(() => vi.restoreAllMocks());

describe('emitNotices', () => {
  it('writes one stderr line per item and nothing to stdout', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    emitNotices([{ path: '/x/opencode.json', kind: 'malformed', code: 'CloseBraceExpected', offset: 7 }], 1, false);
    expect(err).toHaveBeenCalledTimes(2);
    expect(err.mock.calls[0][0]).toContain('/x/opencode.json');
    expect(err.mock.calls[0][0]).toContain('CloseBraceExpected');
    expect(out).not.toHaveBeenCalled();
  });

  it('uses the logger, not stderr, when silent', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    emitNotices([], 0, true);
    expect(err).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('strips control characters', () => {
    expect(sanitizeForNotice('a\u001b[31mb\nc')).toBe('a[31mbc');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    emitNotices([{ path: 'p\u001b\n', kind: 'unreadable', code: 'EACCES' }], undefined, false);
    expect(String(err.mock.calls[0][0])).toBe("[codemie] OpenCode config unreadable: p (EACCES); ignored");
  });

  it('emits nothing when there is nothing to report', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    emitNotices([], undefined, false);
    expect(err).not.toHaveBeenCalled();
  });
});
