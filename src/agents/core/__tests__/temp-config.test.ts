import { describe, it, expect, afterEach } from 'vitest';
import { statSync, unlinkSync, readFileSync } from 'fs';
import { writeConfigToTempFile } from '../temp-config.js';

describe('writeConfigToTempFile', () => {
  const files: string[] = [];
  afterEach(() => {
    for (const f of files.splice(0)) {
      try { unlinkSync(f); } catch { /* gone */ }
    }
  });

  it('writes the content', () => {
    const p = writeConfigToTempFile('{"a":1}', 'x');
    files.push(p);
    expect(readFileSync(p, 'utf-8')).toBe('{"a":1}');
  });

  it.skipIf(process.platform === 'win32')('creates the file with mode 0600', () => {
    const p = writeConfigToTempFile('{}', 'x');
    files.push(p);
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });
});
