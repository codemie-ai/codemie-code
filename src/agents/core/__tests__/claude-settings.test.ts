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

  it('darwin: a per-user plist with a policy key is the only plist; the device plist counts for nothing, also for names only it sets', async () => {
    existing([userPlist, devicePlist]);
    const run = plutil({
      [devicePlist]: json({ env: { U: 'device', ONLY_DEVICE: 'v' } }),
      [userPlist]: json({ env: { U: 'user' } }),
    });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ U: 'user' });
  });

  it.each([
    ['absent', [devicePlist], {}],
    ['failing in plutil', [userPlist, devicePlist], { [userPlist]: 1 }],
  ])('darwin: a per-user plist %s leaves the device plist as the plist source', async (_label, paths, answers) => {
    existing(paths);
    const run = plutil({ ...answers, [devicePlist]: json({ env: { DEVICE: 'v' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ DEVICE: 'v' });
  });

  it('darwin: a per-user plist that reads and holds no policy key leaves no plist source; the device plist is not used', async () => {
    existing([userPlist, devicePlist]);
    files({ [managedFile('darwin')]: json({ env: { MANAGED: 'm' } }) });
    const run = plutil({
      [userPlist]: json({ managedSourcesBehavior: 'first-wins' }),
      [devicePlist]: json({ env: { DEVICE: 'v' } }),
    });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ MANAGED: 'm' });
  });

  it('the plist source over the file source: a shared name is the plist one, a name only the file sets survives', async () => {
    const dir = dropInDir('darwin');
    files({
      [managedFile('darwin')]: json({ env: { SHARED: 'managed', OTEL_METRICS_EXPORTER: 'otlp' } }),
      [join(dir, '10-a.json')]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' } }),
    });
    dirs({ [dir]: ['10-a.json'] });
    existing([devicePlist]);
    const run = plutil({ [devicePlist]: json({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1', SHARED: 'plist' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      SHARED: 'plist',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
    });
  });

  it('a plist exporter name locks the family: every file exporter name is dropped, other names survive', async () => {
    files({
      [managedFile('darwin')]: json({
        env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_HEADERS: 'x=y' },
      }),
    });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318',
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    });
  });

  it('a blank plist exporter value locks nothing: the file exporter names survive', async () => {
    files({ [managedFile('darwin')]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', OTEL_LOGS_EXPORTER: 'otlp' } }) });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: ' ', A: 'plist' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      A: 'plist',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
      OTEL_LOGS_EXPORTER: 'otlp',
    });
  });

  it('a plist otelHeadersHelper with no exporter name locks the family: the file exporter names are dropped', async () => {
    files({ [managedFile('darwin')]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', B: 'file' } }) });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ otelHeadersHelper: '/bin/headers', env: { A: 'plist' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ A: 'plist', B: 'file' });
  });

  it('a file otelHeadersHelper below a plist source drops the file exporter names', async () => {
    files({
      [managedFile('darwin')]: json({
        otelHeadersHelper: '/bin/headers',
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', B: 'file' },
      }),
    });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { A: 'plist' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ A: 'plist', B: 'file' });
  });

  it('a file otelHeadersHelper with no plist source keeps the file exporter names', async () => {
    files({
      [managedFile('darwin')]: json({
        otelHeadersHelper: '/bin/headers',
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', B: 'file' },
      }),
    });

    await expect(readManagedSettingsEnv('darwin', plutil({}))).resolves.toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
      B: 'file',
    });
  });

  it("names differing only in case across the sources: the lower source's spelling is kept with the higher source's value", async () => {
    files({ [managedFile('darwin')]: json({ env: { Foo: 'file', otel_exporter_otlp_endpoint: 'http://c:4318' } }) });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { FOO: 'plist', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      FOO: 'plist',
      Foo: 'plist',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318',
    });
  });

  it('names differing only in case inside the file source: each spelling keeps its own value', async () => {
    const dir = dropInDir('linux');
    files({
      [managedFile('linux')]: json({ env: { otel_metrics_exporter: 'none' } }),
      [join(dir, '10-a.json')]: json({ env: { OTEL_METRICS_EXPORTER: 'otlp' } }),
    });
    dirs({ [dir]: ['10-a.json'] });

    await expect(readManagedSettingsEnv('linux', plutil({}))).resolves.toEqual({
      otel_metrics_exporter: 'none',
      OTEL_METRICS_EXPORTER: 'otlp',
    });
  });

  it('the metrics and traces exporters are outside the family: the file ones survive a plist exporter name', async () => {
    files({
      [managedFile('darwin')]: json({
        env: { OTEL_METRICS_EXPORTER: 'otlp', OTEL_TRACES_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp' },
      }),
    });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://a:4318',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_TRACES_EXPORTER: 'otlp',
    });
  });

  it('a malformed managed file contributes nothing and its drop-in still counts', async () => {
    const dir = dropInDir('linux');
    files({ [managedFile('linux')]: '{ env: ', [join(dir, '10-a.json')]: json({ env: { DROP: 'd' } }) });
    dirs({ [dir]: ['10-a.json'] });

    await expect(readManagedSettingsEnv('linux', plutil({}))).resolves.toEqual({ DROP: 'd' });
  });

  it('an unlistable drop-in directory contributes nothing and the managed file still counts', async () => {
    files({ [managedFile('linux')]: json({ env: { MANAGED: 'm' } }) });
    dirs({ [dropInDir('linux')]: errno('EACCES') });

    await expect(readManagedSettingsEnv('linux', plutil({}))).resolves.toEqual({ MANAGED: 'm' });
  });

  it.each(['linux', 'win32'] as const)('%s: no plist is checked and plutil never runs', async (platform) => {
    files({ [managedFile(platform)]: json({ env: { A: 'managed' } }) });
    existing([userPlist, devicePlist]);
    const run = plutil({ [devicePlist]: json({ env: { A: 'device' } }) });

    await expect(readManagedSettingsEnv(platform, run)).resolves.toEqual({ A: 'managed' });
    expect(run.files).toEqual([]);
    expect(access).not.toHaveBeenCalled();
  });

  it('a malformed managed file and an unlistable drop-in directory contribute nothing and the call resolves', async () => {
    files({ [managedFile('darwin')]: '{ env: ' });
    dirs({ [dropInDir('darwin')]: errno('EACCES') });
    existing([userPlist]);
    const run = plutil({ [userPlist]: json({ env: { USER: 'u' } }) });

    await expect(readManagedSettingsEnv('darwin', run)).resolves.toEqual({ USER: 'u' });
  });

  it('nothing anywhere: an empty record', async () => {
    await expect(readManagedSettingsEnv('darwin', plutil({}))).resolves.toEqual({});
  });
});
