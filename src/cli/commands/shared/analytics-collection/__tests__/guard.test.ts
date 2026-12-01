/**
 * `exitIfRefused` on a home of its own: the sync settings decide whether a launch or `codemie setup` is refused; a
 * refusal prints the collection's text the way `proxy connect` does and exits 1; anything else returns, printing nothing.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setUpHome, stateFile, tearDownHome } from './stand.js';

const h = vi.hoisted(() => ({ resolveError: undefined as Error | undefined }));
vi.mock('../resolve.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../resolve.js')>();
  return {
    ...actual,
    // The actual module of this test's module graph: the factory's copy holds the error classes of the first graph.
    resolveGuardCollection: async () => {
      if (h.resolveError) throw h.resolveError;
      return (await vi.importActual<typeof import('../resolve.js')>('../resolve.js')).resolveGuardCollection();
    },
  };
});

const LOCAL_SETTINGS = {
  webhookUrl: 'https://example.invalid/hook?sig=FAKE',
  format: 'json',
  includeExternal: 'never',
  at: '03:00',
  local: true,
};
const LAUNCH_REFUSAL =
  'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first, then `codemie proxy connect`.';
const SETUP_REFUSAL =
  'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first.';

let home: string;
let printed: string[];
let exitCodes: unknown[];
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
  h.resolveError = undefined;
  printed = [];
  exitCodes = [];
  const record = (...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(record);
  vi.spyOn(console, 'error').mockImplementation(record);
  // Records and returns: a throwing stand-in would be caught by the guard's own fallback around the printer's call,
  // which the real `process.exit` never returns into.
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCodes.push(code);
  }) as never);
});
afterEach(async () => {
  vi.doUnmock('../../../proxy/connect-orchestrator.js');
  vi.restoreAllMocks();
  await tearDownHome(home);
});

const writeSettings = (settings: unknown): void =>
  writeFileSync(join(home, 'analytics-sync.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));

async function exitIfRefused(name: 'launch' | 'setup'): Promise<void> {
  const { exitIfRefused: run } = await import('../guard.js');
  await run(name);
}

// eslint-disable-next-line no-control-regex
const plain = (lines: string[]): string[] => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ''));

describe('exitIfRefused', () => {
  it.each([
    ['launch', LAUNCH_REFUSAL],
    ['setup', SETUP_REFUSAL],
  ] as const)('on a machine in the local mode refuses %s: prints the refusal once and exits 1', async (name, text) => {
    writeSettings(LOCAL_SETTINGS);

    await exitIfRefused(name);

    expect(plain(printed)).toEqual([`✗ ${text}`]);
    expect(exitCodes).toEqual([1]);
  });

  it('a machine in the local mode with a profile added later is refused all the same', async () => {
    writeSettings(LOCAL_SETTINGS);
    writeFileSync(
      join(home, 'codemie-cli.config.json'),
      JSON.stringify({ version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } })
    );

    await exitIfRefused('launch');

    expect(plain(printed)).toEqual([`✗ ${LAUNCH_REFUSAL}`]);
    expect(exitCodes).toEqual([1]);
  });

  it.each([
    ['settings with no local', { ...LOCAL_SETTINGS, local: undefined }],
    ['no settings', undefined],
    ['settings that do not load', '{not json'],
  ] as const)('%s: returns and prints nothing', async (_name, settings) => {
    if (settings !== undefined) writeSettings(settings);

    for (const name of ['launch', 'setup'] as const) await exitIfRefused(name);

    expect(printed).toEqual([]);
    expect(exitCodes).toEqual([]);
  });

  const unreadableRefusal = (): string =>
    `The sync settings at ${join(home, 'analytics-sync.json')} cannot be read, and this machine runs the local analytics ` +
    'mode of `codemie analytics sync`. Mend or remove the file and run `codemie analytics sync install` again.';
  const traces = {
    'a daemon state that says local': () =>
      writeFileSync(stateFile(home), JSON.stringify({ pid: 999999, port: 4001, url: 'http://127.0.0.1:4001', mode: 'local' })),
    'the local spool folder': () => mkdirSync(join(home, 'analytics', 'spool'), { recursive: true }),
    'the exclusion-marks folder': () => mkdirSync(join(home, 'analytics', 'excluded'), { recursive: true }),
  };

  it.each(
    Object.keys(traces).flatMap((trace) => (['launch', 'setup'] as const).map((name) => [trace, name] as const))
  )('settings that do not load with %s → refuses %s: prints the refusal once and exits 1', async (trace, name) => {
    writeSettings('{not json');
    traces[trace as keyof typeof traces]();

    await exitIfRefused(name);

    expect(plain(printed)).toEqual([`✗ ${unreadableRefusal()}`]);
    expect(exitCodes).toEqual([1]);
  });

  it('no settings with a trace of the local mode → returns and prints nothing', async () => {
    traces['the local spool folder']();

    for (const name of ['launch', 'setup'] as const) await exitIfRefused(name);

    expect(printed).toEqual([]);
    expect(exitCodes).toEqual([]);
  });

  it('edge: a collection that does not resolve → returns and prints nothing', async () => {
    writeSettings(LOCAL_SETTINGS);
    h.resolveError = new Error('settings unreadable');

    await exitIfRefused('launch');

    expect(printed).toEqual([]);
    expect(exitCodes).toEqual([]);
  });

  // The local collection loads the printer's module itself, so a module that fails to load fails the resolution first;
  // the printer that reaches the guard broken is one whose call throws.
  const breakPrinter = (): void => {
    vi.doMock('../../../proxy/connect-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/connect-orchestrator.js')>()),
      printProxyError: () => {
        throw new Error('printer broken');
      },
    }));
  };

  it.each([
    ['launch', LAUNCH_REFUSAL],
    ['setup', SETUP_REFUSAL],
  ] as const)(
    'edge: a machine in the local mode whose refusal printer fails still refuses %s: prints the refusal once and exits 1',
    async (name, text) => {
      writeSettings(LOCAL_SETTINGS);
      breakPrinter();

      await exitIfRefused(name);

      expect(plain(printed)).toEqual([`✗ ${text}`]);
      expect(exitCodes).toEqual([1]);
    }
  );

  it('edge: a machine not in the local mode with a broken refusal printer → returns and prints nothing', async () => {
    writeSettings({ ...LOCAL_SETTINGS, local: undefined });
    breakPrinter();

    for (const name of ['launch', 'setup'] as const) await exitIfRefused(name);

    expect(printed).toEqual([]);
    expect(exitCodes).toEqual([]);
  });
});
