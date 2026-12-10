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
    unregister: async () => false,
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
    const { localSessionLines } = await import('../local-lines.js');
    folderFile('s-old.hooks.jsonl', new Date('2026-12-03T00:00:00.000Z'));
    folderFile('s-new.hooks.jsonl', new Date('2026-12-09T10:00:00.000Z'));
    folderFile('s-done.hooks.jsonl', new Date('2026-12-08T10:00:00.000Z'));
    folderFile('s-gone.hooks.jsonl', new Date('2026-11-20T00:00:00.000Z'));
    const spool = join(home, '.codemie', 'analytics', 'spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, 's-open.hooks.ndjson'), '{}\n');

    const lines = await localSessionLines(status(new Date('2026-12-09T03:00:00.000Z')));

    expect(lines).toEqual([
      's-open · local folder · not moved yet · last delivery webhook: not delivered yet',
      's-new · local folder · moved 2026-12-09T10:00:00.000Z · last delivery webhook: not delivered yet',
      's-done · local folder · moved 2026-12-08T10:00:00.000Z · last delivery webhook: 2026-12-09T03:00:00.000Z',
      's-old · local folder · moved 2026-12-03T00:00:00.000Z · last delivery webhook: 2026-12-09T03:00:00.000Z',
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

    /** The doctor's Claude Code hook rows, this CLI resolving `own` for itself; `null`: nothing resolves. */
    async function rowsWith(own: string | null) {
      pathCodemie = own;
      // A running script with no `codemie` beside it: no CLI entry resolves either.
      if (own === null) process.argv[1] = join(home, 'runner', 'runner.js');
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

    it('nothing resolves for this CLI and the hook names an existing file → no row', async () => {
      await writeHookFor(codemieIn('other'));

      expect(await rowsWith(null)).toEqual([]);
    });

    it('nothing resolves for this CLI and the hook names a file that is gone → the error row', async () => {
      const gone = await writeHookFor(join(home, 'gone', 'bin', 'codemie'));

      expect(await rowsWith(null)).toEqual([goneRow(gone)]);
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

    it('the session lines, settings that load → a rejection with the listing\'s error, no unhandled rejection', async () => {
      const { localSessionLines } = await import('../local-lines.js');

      const { outcome, unhandled } = await withRejectedListing((listing) =>
        localSessionLines({ ...status(null), loadSettings: lateSettings() }, listing));

      expect(unhandled).toEqual([]);
      expect(outcome).toEqual({ status: 'rejected', reason: new Error('the folder cannot be listed') });
    });
  });
});
