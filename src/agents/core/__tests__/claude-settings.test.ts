/**
 * @group unit
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn(),
  readdir: vi.fn(),
  access: vi.fn(),
}));

import { access, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  managedDropInDirs,
  managedPlistPaths,
  managedSettingsPaths,
  readManagedSettingsEnv,
  readSettingsEnv,
  type CommandRunner,
} from '../claude-settings.js';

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

describe('readManagedSettingsEnv', () => {
  /** Answers `readdir` by directory: a list is its names, an error is the rejection; any other directory is missing. */
  function dirs(byPath: Record<string, string[] | NodeJS.ErrnoException>): void {
    vi.mocked(readdir).mockImplementation((async (path: unknown) => {
      const answer = byPath[String(path)];
      if (answer === undefined) throw errno('ENOENT');
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof readdir);
  }

  /** `access` resolves only for the given paths. */
  function existing(paths: string[]): void {
    vi.mocked(access).mockImplementation((async (path: unknown) => {
      if (!paths.includes(String(path))) throw errno('ENOENT');
    }) as typeof access);
  }

  /** A plutil runner answering by the plist path (the last argument): a string is its JSON, a number a failing exit. */
  function plutil(byPath: Record<string, string | number>): CommandRunner & { files: string[] } {
    const files: string[] = [];
    const run = async (_command: string, args: string[]) => {
      const file = args[args.length - 1];
      files.push(file);
      const answer = byPath[file];
      return typeof answer === 'number'
        ? { code: answer, stdout: '', stderr: 'bad' }
        : { code: 0, stdout: answer ?? '', stderr: '' };
    };
    return Object.assign(run, { files });
  }

  const managedFile = (platform: NodeJS.Platform): string => managedSettingsPaths(platform)[0];
  const dropInDir = (platform: NodeJS.Platform): string => managedDropInDirs(platform)[0];
  const [userPlist, devicePlist] = managedPlistPaths();

  beforeEach(() => {
    vi.mocked(readFile).mockReset();
    vi.mocked(readdir).mockReset();
    vi.mocked(access).mockReset();
    files({});
    dirs({});
    existing([]);
  });

  it('the managed file alone: its env', async () => {
    files({ [managedFile('linux')]: json({ env: { A: 'managed' } }) });

    await expect(readManagedSettingsEnv('linux', plutil({}))).resolves.toEqual({ A: 'managed' });
  });

  it('a drop-in wins over the managed file, a later drop-in name over an earlier one; hidden and non-JSON files count for nothing', async () => {
    const dir = dropInDir('linux');
    files({
      [managedFile('linux')]: json({ env: { SHARED: 'managed', ONLY_MANAGED: 'm' } }),
      [join(dir, '10-a.json')]: json({ env: { SHARED: 'a', DROP: 'a', ONLY_A: 'x' } }),
      [join(dir, '20-b.json')]: json({ env: { DROP: 'b' } }),
      [join(dir, '.30-hidden.json')]: json({ env: { SHARED: 'hidden', HIDDEN: 'h' } }),
      [join(dir, '40-notes.txt')]: json({ env: { SHARED: 'txt', TXT: 't' } }),
    });
    dirs({ [dir]: ['20-b.json', '.30-hidden.json', '40-notes.txt', '10-a.json'] });

    await expect(readManagedSettingsEnv('linux', plutil({}))).resolves.toEqual({
      SHARED: 'a',
      ONLY_MANAGED: 'm',
      DROP: 'b',
      ONLY_A: 'x',
    });
  });

  it('darwin: the device plist wins over the drop-ins, the per-user plist over the device plist; lower names survive', async () => {
    const dir = dropInDir('darwin');
    files({
      [managedFile('darwin')]: json({ env: { ONLY_MANAGED: 'm', D: 'managed' } }),
      [join(dir, '10-a.json')]: json({ env: { D: 'drop-in', ONLY_DROP: 'd', U: 'drop-in' } }),
    });
    dirs({ [dir]: ['10-a.json'] });
    existing([userPlist, devicePlist]);
    const run = plutil({
      [devicePlist]: json({ env: { D: 'device', U: 'device', ONLY_DEVICE: 'v' } }),
      [userPlist]: json({ env: { U: 'user' } }),
    });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      ONLY_MANAGED: 'm',
      ONLY_DROP: 'd',
      D: 'device',
      U: 'user',
      ONLY_DEVICE: 'v',
    });
  });

  it.each(['linux', 'win32'] as const)('%s: no plist is checked and plutil never runs', async (platform) => {
    files({ [managedFile(platform)]: json({ env: { A: 'managed' } }) });
    existing([userPlist, devicePlist]);
    const run = plutil({ [devicePlist]: json({ env: { A: 'device' } }) });

    await expect(readManagedSettingsEnv(platform, run)).resolves.toEqual({ A: 'managed' });
    expect(run.files).toEqual([]);
    expect(access).not.toHaveBeenCalled();
  });

  it('a malformed managed file and a plist whose plutil exits non-zero count for nothing; the drop-in and the other plist still count', async () => {
    const dir = dropInDir('darwin');
    files({
      [managedFile('darwin')]: '{ env: ',
      [join(dir, '10-a.json')]: json({ env: { DROP: 'd' } }),
    });
    dirs({ [dir]: ['10-a.json'] });
    existing([userPlist, devicePlist]);
    const run = plutil({ [userPlist]: 1, [devicePlist]: json({ env: { DEVICE: 'v' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ DROP: 'd', DEVICE: 'v' });
  });

  it('an unlistable drop-in directory counts for nothing; the managed file and the plist still count', async () => {
    files({ [managedFile('darwin')]: json({ env: { MANAGED: 'm' } }) });
    dirs({ [dropInDir('darwin')]: errno('EACCES') });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { USER: 'u' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ MANAGED: 'm', USER: 'u' });
  });

  it('nothing anywhere: an empty record', async () => {
    await expect(readManagedSettingsEnv('darwin', plutil({}))).resolves.toEqual({});
  });
});
