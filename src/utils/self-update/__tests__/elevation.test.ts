import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it.each(['ENOENT', 'ENXIO', 'EBUSY'])('is true on Windows when the raw disk cannot tell (%s)', (code) => {
    setPlatform('win32');
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('no answer'), { code });
    });

    expect(isElevatedProcess()).toBe(true);
  });

  it.skipIf(platform === 'win32')('is true for root and false for any other user outside Windows', () => {
    const geteuid = vi.spyOn(process, 'geteuid').mockReturnValue(0);
    expect(isElevatedProcess()).toBe(true);
    geteuid.mockReturnValue(501);
    expect(isElevatedProcess()).toBe(false);
  });
});
