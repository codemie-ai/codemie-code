import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StatusDeps } from '@/cli/commands/analytics/sync/status.js';
import type { Scheduler } from '@/cli/commands/analytics/sync/scheduler/index.js';
import type { SyncSettings } from '@/cli/commands/analytics/sync/types.js';

const NOW = new Date('2026-12-09T12:00:00.000Z');
const SETTINGS: SyncSettings = {
  webhookUrl: 'https://hook.example.com/x', format: 'json', at: '03:00', includeExternal: 'always', lookbackDays: 7, taskName: 'com.epam.codemie.analytics-sync',
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-lines-'));
  vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
  vi.resetModules();
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function job(command: Awaited<ReturnType<Scheduler['command']>>): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => ({ removed: false }),
    query: async () => 'enabled',
    exists: async () => 'present',
    command: async () => command,
  };
}

function status(marker: Date | null): StatusDeps {
  return {
    loadSettings: async () => SETTINGS,
    schedulerFor: () => job(null),
    readLog: async () => null,
    readMarker: async () => marker,
    readEmailMarker: async () => null,
    resolveIdentity: async () => 'dev@example.com',
    now: () => NOW,
    print: () => undefined,
  };
}

/** A session file of the analytics folder written at `at`. */
function folderFile(name: string, at: Date): void {
  const dir = join(home, '.codemie', 'analytics', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), '{}\n');
  utimesSync(join(dir, name), at, at);
}

describe('the lines of the local folder', () => {
  it('status: the mode, the sync email, a line per missing Node or script of the job', async () => {
    const { localStatusLines } = await import('../local-lines.js');
    const gone = join(home, 'gone', 'node');

    const lines = await localStatusLines({
      resolveIdentity: async () => 'dev@example.com',
      job: job({ node: gone, entry: process.execPath, args: [], env: {} }),
    });

    expect(lines).toEqual([
      `Mode: local — delivers the OTLP files of ${join(home, '.codemie', 'analytics', 'sessions')} beside the JSON report`,
      '  Sync email:            dev@example.com',
      `  The scheduled job points at a missing Node or script (${gone}) — Run the \`codemie analytics sync install\` line your team lead shared.`,
    ]);
  });

  it('sessions: moved and delivered, moved and not delivered, in the spool; one outside the lookback left out', async () => {
    const { localSessionLines, renderLocalSessionLines } = await import('../local-lines.js');
    folderFile('s-old.hooks.jsonl', new Date('2026-12-03T00:00:00.000Z'));
    folderFile('s-new.hooks.jsonl', new Date('2026-12-09T10:00:00.000Z'));
    folderFile('s-done.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-gone.hooks.jsonl', new Date('2026-11-20T00:00:00.000Z'));
    const spool = join(home, '.codemie', 'analytics', 'spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, 's-open.hooks.ndjson'), '{}\n');

    const sessions = await localSessionLines(status(new Date('2026-12-09T03:00:00.000Z')));

    expect(sessions).toEqual({
      lookbackDays: 7,
      unread: false,
      unreadMessage: null,
      lines: [
        { id: 's-open', move: null, deliveries: [{ target: 'webhook', at: null }], state: 'not_moved' },
        { id: 's-new', move: '2026-12-09T10:00:00.000Z', deliveries: [{ target: 'webhook', at: null }], state: 'moved_not_delivered' },
        { id: 's-done', move: '2026-12-08T10:00:00.000Z', deliveries: [{ target: 'webhook', at: '2026-12-09T03:00:00.000Z' }], state: 'moved_delivered' },
        { id: 's-old', move: '2026-12-03T00:00:00.000Z', deliveries: [{ target: 'webhook', at: '2026-12-09T03:00:00.000Z' }], state: 'moved_delivered' },
      ],
    });
    expect(renderLocalSessionLines(sessions.lines)).toEqual([
      's-open · local folder · not moved yet · last delivery webhook: not delivered yet',
      's-new · local folder · moved 2026-12-09T10:00:00.000Z · last delivery webhook: not delivered yet',
      's-done · local folder · moved 2026-12-08T10:00:00.000Z · last delivery webhook: 2026-12-09T03:00:00.000Z',
      's-old · local folder · moved 2026-12-03T00:00:00.000Z · last delivery webhook: 2026-12-09T03:00:00.000Z',
    ]);
  });

  it('sessions: a move marker → move not finished and not delivered, with folder files, without, outside the lookback, still in the local spool', async () => {
    const { localSessionLines, renderLocalSessionLines } = await import('../local-lines.js');
    folderFile('s-cut.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-cut.moving', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-bare.moving', new Date('2026-12-08T11:00:00.000Z'));
    folderFile('s-stale.hooks.jsonl', new Date('2026-11-20T00:00:00.000Z'));
    folderFile('s-stale.moving', new Date('2026-11-20T00:00:00.000Z'));
    folderFile('s-done.hooks.jsonl', new Date('2026-12-07T10:00:00.000Z'));
    folderFile('s-held.moving', new Date('2026-12-08T12:00:00.000Z'));
    folderFile('s-held-cut.hooks.jsonl', new Date('2026-12-08T12:00:00.000Z'));
    folderFile('s-held-cut.moving', new Date('2026-12-08T12:00:00.000Z'));
    const spool = join(home, '.codemie', 'analytics', 'spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, 's-held.hooks.ndjson'), '{}\n');
    writeFileSync(join(spool, 's-held-cut.hooks.ndjson'), '{}\n');

    const lines = renderLocalSessionLines((await localSessionLines(status(new Date('2026-12-09T03:00:00.000Z')))).lines);

    expect(lines).toEqual([
      's-bare · local folder · move not finished · last delivery webhook: not delivered yet',
      's-held · local folder · move not finished · last delivery webhook: not delivered yet',
      's-held-cut · local folder · move not finished · last delivery webhook: not delivered yet',
      's-cut · local folder · move not finished · last delivery webhook: not delivered yet',
      's-done · local folder · moved 2026-12-07T10:00:00.000Z · last delivery webhook: 2026-12-09T03:00:00.000Z',
      's-stale · local folder · move not finished · last delivery webhook: not delivered yet',
    ]);
  });

  it('sessions: a move marker and no target → move not finished · not delivered yet', async () => {
    const { localSessionLines, renderLocalSessionLines } = await import('../local-lines.js');
    folderFile('s-cut.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-cut.moving', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-done.hooks.jsonl', new Date('2026-12-07T10:00:00.000Z'));

    const lines = renderLocalSessionLines((await localSessionLines({ ...status(null), loadSettings: async () => null })).lines);

    expect(lines).toEqual([
      's-cut · local folder · move not finished · not delivered yet',
      's-done · local folder · moved 2026-12-07T10:00:00.000Z · not delivered yet',
    ]);
  });

  it('doctor: the folder missing, the job enabled, each with its hint; no sign-in or delivery-to-backend row', async () => {
    const { localDoctorSections } = await import('../local-lines.js');

    const [section] = await localDoctorSections(status(null));

    expect(section.title).toBe('Local analytics');
    expect(section.rows.slice(0, 2)).toEqual([
      {
        status: 'warn',
        message: `Local analytics folder is missing (${join(home, '.codemie', 'analytics', 'sessions')})`,
        hint: 'Run the `codemie analytics sync install` line your team lead shared.',
      },
      { status: 'ok', message: 'Scheduled job com.epam.codemie.analytics-sync: enabled' },
    ]);
    expect(section.rows.slice(-2)).toEqual([
      { status: 'info', message: 'Last run (webhook): never' },
      { status: 'info', message: 'Last delivery to webhook: not delivered yet' },
    ]);
  });

  it('doctor: a failed last run stays a warn row (as before the shared grade), a partial send too; an old sent run is a warn', async () => {
    const { localDoctorSections } = await import('../local-lines.js');
    const lastRunRow = async (log: string) =>
      (await localDoctorSections({ ...status(null), readLog: async () => log }))[0].rows.find((r) => r.message.startsWith('Last run (webhook)'));

    expect(await lastRunRow('2026-12-09T03:00:05.000Z fail send HTTP 500 target=webhook'))
      .toMatchObject({ status: 'warn', hint: 'Run `codemie analytics sync status`.' });
    expect(await lastRunRow('2026-12-09T03:00:05.000Z fail export boom (sent 2 files 2048) target=webhook')).toMatchObject({ status: 'warn' });
    expect(await lastRunRow('2026-12-01T03:00:05.000Z ok sent r.json 12 target=webhook')).toMatchObject({ status: 'warn' });
    expect(await lastRunRow('2026-12-09T03:00:05.000Z ok sent r.json 12 target=webhook')).toMatchObject({ status: 'ok' });
  });

  it('doctor: a job state that could not be checked is an info row, a disabled job the OS does not know is an error', async () => {
    const { localDoctorSections } = await import('../local-lines.js');
    const jobRow = async (state: 'unchecked' | 'disabled', presence: 'absent' | 'unknown') => {
      const scheduler = { ...job(null), query: async () => state, exists: async () => presence } as Scheduler;
      return (await localDoctorSections({ ...status(null), schedulerFor: () => scheduler }))[0].rows.find((r) => r.message.startsWith('Scheduled job'));
    };

    expect(await jobRow('unchecked', 'unknown')).toMatchObject({ status: 'info', message: expect.stringContaining('could not be checked') });
    expect(await jobRow('disabled', 'absent')).toMatchObject({ status: 'error' });
    expect(await jobRow('disabled', 'unknown')).toMatchObject({ status: 'info' });
  });

  it('doctor: the folder row over 300 000 sessions names the count and the newest time', async () => {
    const { localDoctorSections } = await import('../local-lines.js');
    const sessions = new Map<string, number>();
    for (let i = 0; i < 300_000; i++) sessions.set(`s${i}`, Date.parse('2026-12-01T00:00:00.000Z') + i);

    const [section] = await localDoctorSections(status(null), Promise.resolve(sessions));

    expect(section.rows[0]).toEqual({ status: 'ok', message: 'Local analytics folder: 300000 sessions, newest 2026-12-01T00:04:59.999Z' });
  });

  describe('doctor: the Claude Code hook', () => {
    const HINT = 'Run the `codemie analytics sync install` line your team lead shared.';
    const argv1 = process.argv[1];
    /** What `PATH` answers for `codemie`; `null` finds none. */
    let pathCodemie: string | null;

    beforeEach(() => {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      pathCodemie = null;
      vi.doMock('@/utils/processes.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('@/utils/processes.js')>()),
        getCommandPath: async () => pathCodemie,
      }));
    });

    afterEach(() => {
      vi.doUnmock('@/utils/processes.js');
      process.argv[1] = argv1;
    });

    function writeHook(command: string): void {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
        hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command }] }] },
      }));
    }

    /** Writes the hook command the writer builds when this CLI resolves `file` for itself; the path it names. */
    async function writeHookFor(file: string): Promise<string> {
      pathCodemie = file;
      const { parseHookCommandHead, resolveCodemieBinary, resolveHookCommand } = await import('@/utils/hook-command.js');
      const command = resolveHookCommand('codemie hook --agent claude-code-otlp', await resolveCodemieBinary());
      writeHook(command);
      return parseHookCommandHead(command)?.paths.at(-1) ?? '';
    }

    /**
     * The doctor's Claude Code hook rows, this CLI resolving `own` for itself; `null`: no `codemie` on PATH, so it
     * resolves its stable global entry.
     */
    async function rowsWith(own: string | null) {
      pathCodemie = own;
      const { localDoctorSections } = await import('../local-lines.js');
      const [section] = await localDoctorSections(status(null));
      return section.rows.filter((row) => row.message.startsWith('The Claude Code hook'));
    }

    /** An existing `codemie` file in `dir` under the temp home. */
    function codemieIn(dir: string): string {
      mkdirSync(join(home, dir), { recursive: true });
      const file = join(home, dir, 'codemie');
      writeFileSync(file, '');
      return file;
    }

    const goneRow = (file: string) => ({ status: 'error', message: `The Claude Code hook points at a missing Node or script (${file})`, hint: HINT });

    it('a file that is gone → the error row, with the reinstall hint', async () => {
      const gone = await writeHookFor(join(home, 'gone', 'bin', 'codemie'));

      expect(await rowsWith(codemieIn('own'))).toEqual([goneRow(gone)]);
    });

    it('a literal unquoted absolute path to a file that is gone → the error row', async () => {
      const gone = resolve(home, 'unquoted', 'codemie');
      writeHook(`${gone} hook --agent claude-code-otlp`);

      expect(await rowsWith(codemieIn('own'))).toEqual([goneRow(gone)]);
    });

    it('another CLI\'s file → the warn row naming it, with the reinstall hint', async () => {
      const other = await writeHookFor(codemieIn('other'));

      expect(await rowsWith(codemieIn('own'))).toEqual([{
        status: 'warn',
        message: `The Claude Code hook runs another CodeMie CLI (${other})`,
        hint: HINT,
      }]);
    });

    it('this CLI\'s own file → no row', async () => {
      const own = codemieIn('own');
      await writeHookFor(own);

      expect(await rowsWith(own)).toEqual([]);
    });

    it('no codemie on PATH, so this CLI resolves its stable entry, and the hook names another existing file → the other-CLI warning', async () => {
      await writeHookFor(codemieIn('other'));

      const rows = await rowsWith(null);

      expect(rows).toEqual([expect.objectContaining({
        status: 'warn',
        message: expect.stringContaining('The Claude Code hook runs another CodeMie CLI'),
      })]);
    });

    it('no codemie on PATH and the hook names a file that is gone → the error row', async () => {
      const gone = await writeHookFor(join(home, 'gone', 'bin', 'codemie'));

      expect(await rowsWith(null)).toEqual([goneRow(gone)]);
    });
  });

  describe('the count of the local sessions', () => {
    const line = (id: string, state: string) => ({ id, move: null, deliveries: [], state }) as never;

    it('every state with sessions, in order, the moved ones split by delivery', async () => {
      const { localSessionCountRow } = await import('../local-lines.js');
      const lines = [
        ...['a', 'b', 'c'].map((id) => line(id, 'not_moved')),
        line('d', 'move_unfinished'),
        ...Array.from({ length: 10 }, (_, i) => line(`e${i}`, 'moved_delivered')),
        line('f', 'moved_not_delivered'),
        line('g', 'moved_not_delivered'),
      ];

      expect(localSessionCountRow({ lines, lookbackDays: 7, unread: false, unreadMessage: null })).toEqual({
        status: 'info',
        message: 'Sessions of the last 7 days: 3 not moved yet, 1 move not finished, 12 moved — 10 delivered, 2 not delivered yet',
        hint: 'Run `codemie proxy analytics status` for the list.',
      });
    });

    it('a state with no session gets no part; every session in one state → one count', async () => {
      const { localSessionCountRow } = await import('../local-lines.js');

      expect(localSessionCountRow({ lines: [line('a', 'moved_delivered'), line('b', 'moved_delivered')], lookbackDays: 3, unread: false, unreadMessage: null })?.message)
        .toBe('Sessions of the last 3 days: 2 moved — 2 delivered');
      expect(localSessionCountRow({ lines: [line('a', 'not_moved')], lookbackDays: 1, unread: false, unreadMessage: null })?.message)
        .toBe('Sessions of the last 1 day: 1 not moved yet');
    });

    it('no session → no row', async () => {
      const { localSessionCountRow } = await import('../local-lines.js');

      expect(localSessionCountRow({ lines: [], lookbackDays: 7, unread: false, unreadMessage: null })).toBeNull();
    });

    it('a part that could not be read → could not be counted, never a count', async () => {
      const { localSessionCountRow } = await import('../local-lines.js');

      expect(localSessionCountRow({ lines: [line('a', 'not_moved')], lookbackDays: 7, unread: true, unreadMessage: 'EACCES' })).toEqual({
        status: 'info',
        message: 'Sessions of the last 7 days could not be counted',
        hint: 'Run `codemie proxy analytics status` to see which part cannot be read.',
      });
    });

    it.each([
      ['the settings', (s: StatusDeps): StatusDeps => ({ ...s, loadSettings: async () => { throw new Error('EACCES: denied'); } })],
      ['a target\'s marker', (s: StatusDeps): StatusDeps => ({ ...s, readMarker: async () => { throw new Error('EACCES: denied'); } })],
    ])('%s that cannot be read → the answer is unread, with its error\'s message', async (_case, broken) => {
      const { localSessionLines } = await import('../local-lines.js');
      folderFile('s-done.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));

      const sessions = await localSessionLines(broken(status(new Date('2026-12-09T03:00:00.000Z'))));
      expect(sessions.unread).toBe(true);
      expect(sessions.unreadMessage).toBe('EACCES: denied');
    });

    it('two parts that cannot be read → the first one\'s message', async () => {
      const { localSessionLines } = await import('../local-lines.js');
      const listing = Promise.reject(new Error('the folder cannot be listed'));
      const brokenMarker: StatusDeps = { ...status(null), readMarker: async () => { throw new Error('the marker is unreadable'); } };

      expect((await localSessionLines(brokenMarker, listing)).unreadMessage).toBe('the folder cannot be listed');
    });

    it('a local spool that cannot be listed → the answer is unread', async () => {
      const { localSessionLines } = await import('../local-lines.js');
      folderFile('s-done.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));
      // A file where the spool belongs: a listing that fails on every platform, whoever runs it.
      writeFileSync(join(home, '.codemie', 'analytics', 'spool'), '');

      expect((await localSessionLines(status(null))).unread).toBe(true);
    });

    it('51 sessions → all 51 in the answer, 50 rows rendered and `… and 1 more`', async () => {
      const { localSessionLines, renderLocalSessionLines } = await import('../local-lines.js');
      for (let i = 0; i < 51; i++) folderFile(`s-${String(i).padStart(2, '0')}.hooks.jsonl`, new Date(Date.parse('2026-12-08T00:00:00.000Z') + i * 60_000));

      const sessions = await localSessionLines(status(null));
      const rows = renderLocalSessionLines(sessions.lines);

      expect(sessions.lines).toHaveLength(51);
      expect(rows).toHaveLength(51);
      expect(rows[0]).toBe('s-50 · local folder · moved 2026-12-08T00:50:00.000Z · last delivery webhook: not delivered yet');
      expect(rows.at(-1)).toBe('… and 1 more');
    });
  });

  describe('a listing that has rejected while the settings still load', () => {
    /** Settings that settle only after a macrotask: rejected with `error`, else loaded. */
    const lateSettings = (error?: Error) => (): Promise<SyncSettings> =>
      new Promise((resolveSettings, rejectSettings) => setImmediate(() => (error ? rejectSettings(error) : resolveSettings(SETTINGS))));

    /** Runs `answer` over a listing that has rejected; its outcome and every unhandled rejection meanwhile. */
    async function withRejectedListing(answer: (listing: Promise<never>) => Promise<unknown>) {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const [outcome] = await Promise.allSettled([answer(Promise.reject(new Error('the folder cannot be listed')))]);
        // Node reports a rejection left without a handler once the current macrotask ends.
        await new Promise((resolveTick) => setImmediate(resolveTick));
        return { outcome, unhandled };
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    }

    it('the doctor, settings that throw → the settings\' error row, no unhandled rejection', async () => {
      const { localDoctorSections } = await import('../local-lines.js');

      const { outcome, unhandled } = await withRejectedListing((listing) =>
        localDoctorSections({ ...status(null), loadSettings: lateSettings(new Error('the settings are unreadable')) }, listing));

      expect(unhandled).toEqual([]);
      expect(outcome).toEqual({
        status: 'fulfilled',
        value: [{ title: 'Local analytics', rows: [{ status: 'error', message: 'the settings are unreadable', hint: 'Run the `codemie analytics sync install` line your team lead shared.' }] }],
      });
    });

    it('the doctor, settings that load → a rejection with the listing\'s error, no unhandled rejection', async () => {
      const { localDoctorSections } = await import('../local-lines.js');

      const { outcome, unhandled } = await withRejectedListing((listing) =>
        localDoctorSections({ ...status(null), loadSettings: lateSettings() }, listing));

      expect(unhandled).toEqual([]);
      expect(outcome).toEqual({ status: 'rejected', reason: new Error('the folder cannot be listed') });
    });

    it('the session lines, settings that load → answered as unread, no unhandled rejection', async () => {
      const { localSessionLines } = await import('../local-lines.js');

      const { outcome, unhandled } = await withRejectedListing((listing) =>
        localSessionLines({ ...status(null), loadSettings: lateSettings() }, listing));

      expect(unhandled).toEqual([]);
      expect(outcome).toEqual({ status: 'fulfilled', value: { lines: [], lookbackDays: 7, unread: true, unreadMessage: 'the folder cannot be listed' } });
    });
  });
});
