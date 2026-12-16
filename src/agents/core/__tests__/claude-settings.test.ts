/**
 * @group unit
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn(),
}));

import { readFile } from 'node:fs/promises';
import { readSettingsEnv } from '../claude-settings.js';

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/** Answers `readFile` by path: a string is the content, an error is the rejection. */
function files(byPath: Record<string, string | NodeJS.ErrnoException>): void {
  vi.mocked(readFile).mockImplementation((async (path: unknown) => {
    const answer = byPath[String(path)];
    if (answer === undefined) throw errno('ENOENT');
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof readFile);
}

const json = (value: unknown): string => JSON.stringify(value);

describe('readSettingsEnv', () => {
  beforeEach(() => {
    vi.mocked(readFile).mockReset();
  });

  it('merges the files in order, a later file winning on a shared name', async () => {
    files({
      '/a.json': json({ env: { SHARED: 'a', ONLY_A: 'x' } }),
      '/b.json': json({ env: { SHARED: 'b', ONLY_B: 'y' } }),
    });

    await expect(readSettingsEnv(['/a.json', '/b.json'])).resolves.toEqual({ SHARED: 'b', ONLY_A: 'x', ONLY_B: 'y' });
  });

  it('takes numbers and booleans as strings and drops objects, arrays and null', async () => {
    files({ '/a.json': json({ env: { N: 1, B: true, O: { k: 'v' }, A: ['v'], Z: null, S: 's' } }) });

    await expect(readSettingsEnv(['/a.json'])).resolves.toEqual({ N: '1', B: 'true', S: 's' });
  });

  it.each([
    ['a string', { env: 'X=1' }],
    ['an array', { env: ['X=1'] }],
    ['null', { env: null }],
    ['missing', { other: true }],
  ])('a file whose env is %s contributes nothing', async (_label, content) => {
    files({ '/a.json': json({ env: { KEPT: 'k' } }), '/b.json': json(content) });

    await expect(readSettingsEnv(['/a.json', '/b.json'])).resolves.toEqual({ KEPT: 'k' });
  });

  it.each([
    ['absent', errno('ENOENT')],
    ['unreadable', errno('EACCES')],
    ['not JSON', '{ env: '],
    ['JSON that is not an object', json(['env'])],
  ])('a file that is %s contributes nothing and the call resolves', async (_label, answer) => {
    files({ '/a.json': json({ env: { KEPT: 'k' } }), '/b.json': answer });

    await expect(readSettingsEnv(['/b.json', '/a.json'])).resolves.toEqual({ KEPT: 'k' });
  });

  it('resolves to an empty record for an empty list without reading anything', async () => {
    await expect(readSettingsEnv([])).resolves.toEqual({});
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reads the files in the order given and no other path', async () => {
    files({});

    await readSettingsEnv(['/b.json', '/a.json']);

    expect(vi.mocked(readFile).mock.calls.map((call) => call[0])).toEqual(['/b.json', '/a.json']);
  });
});
