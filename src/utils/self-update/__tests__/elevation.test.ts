import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { isElevatedProcess } from '../elevation.js';

describe('isElevatedProcess', () => {
  const platform = process.platform;

  function setPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value, configurable: true });
  }

  afterEach(() => {
    setPlatform(platform);
    vi.restoreAllMocks();
  });

  it('is true on Windows when the raw disk opens (an Administrator token)', () => {
    setPlatform('win32');
    const open = vi.spyOn(fs, 'openSync').mockReturnValue(99);
    vi.spyOn(fs, 'closeSync').mockImplementation(() => undefined);

    expect(isElevatedProcess()).toBe(true);
    expect(String(open.mock.calls[0][0]).toUpperCase()).toContain('PHYSICALDRIVE0');
  });

  it.each(['EPERM', 'EACCES'])('is false on Windows when the raw disk is refused (%s)', (code) => {
    setPlatform('win32');
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code });
    });

    expect(isElevatedProcess()).toBe(false);
  });

  describe.each(['ENOENT', 'ENXIO', 'EBUSY'])('on Windows when the raw disk cannot tell (%s)', (code) => {
    beforeEach(() => {
      setPlatform('win32');
      vi.spyOn(fs, 'openSync').mockImplementation(() => {
        throw Object.assign(new Error('no answer'), { code });
      });
    });

    it.each(['EPERM', 'EACCES'])('is false when the system config folder is refused (%s)', (refusal) => {
      const list = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        throw Object.assign(new Error('denied'), { code: refusal });
      });

      expect(isElevatedProcess()).toBe(false);
      expect(String(list.mock.calls[0][0])).toMatch(/System32\\config$/);
    });

    it('is true when the system config folder can be listed', () => {
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);

      expect(isElevatedProcess()).toBe(true);
    });

    it('is true when the system config folder cannot tell either', () => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        throw Object.assign(new Error('no such folder'), { code: 'ENOENT' });
      });

      expect(isElevatedProcess()).toBe(true);
    });
  });

  // Checks the real path: a wrong one would answer ENOENT and leave updates off without a trace.
  it.runIf(platform === 'win32')('names a system config folder that exists', () => {
    let code: string | undefined;
    try {
      fs.readdirSync('\\\\?\\GLOBALROOT\\SystemRoot\\System32\\config');
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }

    expect([undefined, 'EPERM', 'EACCES']).toContain(code);
  });

  it.skipIf(platform === 'win32')('is true for root and false for any other user outside Windows', () => {
    const geteuid = vi.spyOn(process, 'geteuid').mockReturnValue(0);
    expect(isElevatedProcess()).toBe(true);
    geteuid.mockReturnValue(501);
    expect(isElevatedProcess()).toBe(false);
  });
});
