/**
 * The local doctor's folder row when a folder file is gone between the listing and its `stat`, and its rows of a
 * missing Node or CLI of the registered job and of the Copilot hooks.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StatusDeps } from '../../../analytics/sync/status.js';
import type { JobCommand, Scheduler } from '../../../analytics/sync/scheduler/index.js';
import { setUpHome, tearDownHome } from './stand.js';

const gone = vi.hoisted(() => new Set<string>());
/** Directories whose listing is refused (EACCES). */
const denied = vi.hoisted(() => new Set<string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (path: string, ...rest: unknown[]) => {
    if (gone.has(String(path))) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: 'ENOENT' });
    }
    return (actual.stat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  };
  const readdir = async (path: string, ...rest: unknown[]) => {
    if (denied.has(String(path))) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${path}'`), { code: 'EACCES' });
    }
    return (actual.readdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  };
  return { ...actual, stat, readdir };
});

const JOB = 'CodeMieLocalDoctorTestJob';
const NEWEST = new Date('2026-11-20T10:00:00.000Z');

let home: string;
let folder: string;
beforeEach(() => {
  home = setUpHome();
  folder = join(home, 'analytics', 'sessions');
  mkdirSync(folder, { recursive: true });
  for (const name of ['s1.hooks.jsonl', 's2.hooks.jsonl']) {
    writeFileSync(join(folder, name), '{}\n');
    utimesSync(join(folder, name), NEWEST, NEWEST);
  }
});
afterEach(async () => {
  gone.clear();
  denied.clear();
  await tearDownHome(home);
});

function status(job: Partial<Scheduler> = {}, localJob?: { node: string; entry: string }): StatusDeps {
  return {
    loadSettings: async () => ({
      webhookUrl: 'https://hooks.example.invalid/x?sig=FAKE',
      format: 'json',
      includeExternal: 'never',
      at: '03:00',
      taskName: JOB,
      local: true,
      ...(localJob !== undefined && { localJob }),
    }),
    schedulerFor: (name: string) => ({
      preflight: async () => undefined,
      register: async () => ({}),
      unregister: async () => false,
      query: async () => 'enabled' as const,
      exists: async () => 'present' as const,
      command: async () => null,
      ...(name === JOB ? job : {}),
    }),
    readLog: async () => null,
    readMarker: async () => null,
    now: () => new Date('2026-11-22T00:00:00.000Z'),
    print: () => undefined,
    modeLines: () => [],
    resolveIdentity: async () => 'jane.doe@x.com',
  };
}

async function folderLine(): Promise<string> {
  const { localDoctorPlan } = await import('../local-doctor.js');
  return (await localDoctorPlan(status()).deliveryHealth({ json: false })).lines[0];
}

describe('localDoctorPlan — the analytics folder row', () => {
  it('leaves out a file gone at its stat: one of two sessions is counted', async () => {
    gone.add(join(folder, 's2.hooks.jsonl'));

    expect(await folderLine()).toBe('Local analytics folder: 1 session, newest 2026-11-20T10:00:00.000Z');
  });

  it('is the 0 sessions row when every file is gone at its stat', async () => {
    gone.add(join(folder, 's1.hooks.jsonl'));
    gone.add(join(folder, 's2.hooks.jsonl'));

    expect(await folderLine()).toBe('Local analytics folder: 0 sessions');
  });
});

describe('localDoctorPlan — the rows of a missing Node or CLI', () => {
  const REINSTALL = 'Run `codemie analytics sync install` again.';

  /** The rows of `proxy analytics status` after the folder row. */
  async function rows(deps: StatusDeps): Promise<{ status: string; message: string; hint?: string }[]> {
    const { localDoctorPlan } = await import('../local-doctor.js');
    const { json } = await localDoctorPlan(deps).deliveryHealth({ json: true });
    return (json as { status: string; message: string; hint?: string }[]).slice(1);
  }

  function entry(): string {
    const path = join(home, 'bin', 'codemie.js');
    mkdirSync(join(home, 'bin'), { recursive: true });
    writeFileSync(path, '');
    return path;
  }

  const jobOf = (node: string, script: string): JobCommand => ({ node, entry: script, args: ['analytics', 'sync', 'run', '--scheduled'], env: {} });

  it('a registered job whose Node is gone: its row with the reinstall hint', async () => {
    const gonePath = join(home, 'gone', 'node');

    expect(await rows(status({ command: async () => jobOf(gonePath, entry()) }))).toEqual([
      { status: 'ok', message: `Scheduled job ${JOB}: enabled` },
      { status: 'error', message: `The scheduled job points at a missing Node or CLI (${gonePath})`, hint: REINSTALL },
    ]);
  });

  it('a registered job whose Node and CLI are there: no path row', async () => {
    expect(await rows(status({ command: async () => jobOf(process.execPath, entry()) }))).toEqual([
      { status: 'ok', message: `Scheduled job ${JOB}: enabled` },
    ]);
  });

  it('no job registered: no path row', async () => {
    expect(await rows(status({ query: async () => 'disabled', command: async () => null }))).toEqual([
      { status: 'error', message: `Scheduled job ${JOB}: not registered or disabled`, hint: REINSTALL },
    ]);
  });

  it('settings whose localJob paths are gone while the registered job\'s exist: no path row, its presence not asked', async () => {
    const deps = status(
      {
        command: async () => jobOf(process.execPath, entry()),
        exists: async () => { throw new Error('exists() must not be called'); },
      },
      { node: join(home, 'old', 'node'), entry: join(home, 'old', 'codemie.js') }
    );

    expect(await rows(deps)).toEqual([{ status: 'ok', message: `Scheduled job ${JOB}: enabled` }]);
  });

  describe('a registered job that cannot be read: the saved paths', () => {
    it('present, its localJob Node gone: the row of that path', async () => {
      const gonePath = join(home, 'gone', 'node');
      const deps = status({ exists: async () => 'present', command: async () => null }, { node: gonePath, entry: entry() });

      expect(await rows(deps)).toEqual([
        { status: 'ok', message: `Scheduled job ${JOB}: enabled` },
        { status: 'error', message: `The scheduled job points at a missing Node or CLI (${gonePath})`, hint: REINSTALL },
      ]);
    });

    it.each(['absent', 'unknown'] as const)('%s: no path row', async (presence) => {
      const deps = status({ exists: async () => presence, command: async () => null }, { node: join(home, 'gone', 'node'), entry: entry() });

      expect(await rows(deps)).toEqual([{ status: 'ok', message: `Scheduled job ${JOB}: enabled` }]);
    });

    it('settings with no localJob: no path row', async () => {
      expect(await rows(status({ exists: async () => 'present', command: async () => null }))).toEqual([
        { status: 'ok', message: `Scheduled job ${JOB}: enabled` },
      ]);
    });
  });

  it('a Copilot CLI hook whose Node is gone: its row', async () => {
    const gonePath = join(home, 'gone', 'node');
    const { writeCopilotCliOtlpConfig } = await import('../../../proxy/connectors/copilot-cli-otlp.js');
    await writeCopilotCliOtlpConfig({ runtime: { node: gonePath, env: {} } });

    expect(await rows(status({ command: async () => jobOf(process.execPath, entry()) }))).toContainEqual({
      status: 'error',
      message: `The Copilot CLI hook points at a missing Node or CLI (${gonePath})`,
      hint: REINSTALL,
    });
  });

  it('a Copilot Chat hook whose Node is gone: its row', async () => {
    const gonePath = join(home, 'gone', 'node');
    const { writeCopilotChatOtlpConfig } = await import('../../../proxy/connectors/copilot-chat-otlp.js');
    await writeCopilotChatOtlpConfig({ runtime: { node: gonePath, env: {} } });

    expect(await rows(status({ command: async () => jobOf(process.execPath, entry()) }))).toContainEqual({
      status: 'error',
      message: `The Copilot Chat hook points at a missing Node or CLI (${gonePath})`,
      hint: REINSTALL,
    });
  });

  it('no hook file: no hook row', async () => {
    const found = await rows(status({ command: async () => jobOf(process.execPath, entry()) }));

    expect(found.filter((row) => row.message.includes('hook points at'))).toEqual([]);
  });
});

describe('localDoctorPlan — the clients found and not set up', () => {
  const REASON = 'Claude Code settings at /x/settings.json is not valid JSON and was not changed.';

  async function localRows(notSetUp: () => Promise<{ label: string; reason?: string }[]>) {
    const { localDoctorPlan } = await import('../local-doctor.js');
    return localDoctorPlan(status(), notSetUp).extraSections();
  }

  it('one entry with a reason: its warning after the job rows, with the hint to fix it first', async () => {
    const rows = await localRows(async () => [{ label: 'Claude Code', reason: REASON }]);

    expect(rows.map((row) => row.message).slice(0, 3)).toEqual([
      'Local analytics folder: 2 sessions, newest 2026-11-20T10:00:00.000Z',
      `Scheduled job ${JOB}: enabled`,
      `Claude Code is on this machine and is not set up for the local mode: ${REASON}`,
    ]);
    expect(rows[2]).toEqual({
      id: 'local',
      status: 'warn',
      message: `Claude Code is on this machine and is not set up for the local mode: ${REASON}`,
      hint: 'Fix that, then run `codemie analytics sync install` again.',
    });
  });

  it('one entry with no reason: its warning with the reinstall hint', async () => {
    const rows = await localRows(async () => [{ label: 'Claude Code' }]);

    expect(rows).toContainEqual({
      id: 'local',
      status: 'warn',
      message: 'Claude Code is on this machine and is not set up for the local mode',
      hint: 'Run `codemie analytics sync install` again.',
    });
  });

  it('no entry: no such row', async () => {
    const rows = await localRows(async () => []);

    expect(rows.filter((row) => row.message.includes('is not set up for the local mode'))).toEqual([]);
  });

  describe('the real lookup', () => {
    // A `claude` on this machine's PATH may add a Claude Code row of its own: only the Copilot CLI row is asserted.
    async function realRows() {
      const { localDoctorPlan } = await import('../local-doctor.js');
      return localDoctorPlan(status()).extraSections();
    }

    it('Copilot CLI found and not set up: its warning with the reinstall hint', async () => {
      writeFileSync(join(home, 'no-copilot'), '');

      expect(await realRows()).toContainEqual({
        id: 'local',
        status: 'warn',
        message: 'Copilot CLI is on this machine and is not set up for the local mode',
        hint: 'Run `codemie analytics sync install` again.',
      });
    });

    it('Copilot CLI not on the machine: no row of it', async () => {
      const rows = await realRows();

      expect(rows.filter((row) => row.message.startsWith('Copilot CLI is on this machine'))).toEqual([]);
    });
  });
});

describe('localDoctorPlan — the session lines', () => {
  const HOUR = 3_600_000;
  const NOW = new Date('2026-11-22T00:00:00.000Z');

  function folderFile(name: string, ageMs: number): void {
    const at = new Date(NOW.getTime() - ageMs);
    writeFileSync(join(folder, name), '{}\n');
    utimesSync(join(folder, name), at, at);
  }

  function spoolFile(name: string): void {
    const spool = join(home, 'analytics', 'spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, name), '{}\n');
  }

  async function report() {
    const { localDoctorPlan } = await import('../local-doctor.js');
    return localDoctorPlan(status()).sessionLines();
  }

  it('a session in the local spool: local mode, not moved yet', async () => {
    spoolFile('sp1.hooks.ndjson');

    expect((await report()).lines).toEqual([
      { id: 'sp1', mode: 'local', project: null, environment: null, lastDeliveryAt: null, movedAt: null, state: null },
    ]);
  });

  it('a folder session written 1 hour ago: its newest mtime is the moved time; one 25 hours old is absent', async () => {
    folderFile('recent.hooks.jsonl', 2 * HOUR);
    folderFile('recent.otel_logs.jsonl', HOUR);
    folderFile('old.hooks.jsonl', 25 * HOUR);

    const { lines, olderDaemon } = await report();

    expect(olderDaemon).toBe(false);
    expect(lines).toEqual([
      {
        id: 'recent',
        mode: 'local',
        project: null,
        environment: null,
        lastDeliveryAt: null,
        movedAt: new Date(NOW.getTime() - HOUR).toISOString(),
        state: null,
      },
    ]);
  });

  it('a session in both the spool and the folder is one line, not moved yet; not-moved first, then newest moved', async () => {
    spoolFile('both.hooks.ndjson');
    folderFile('both.hooks.jsonl', HOUR);
    folderFile('a.hooks.jsonl', 3 * HOUR);
    folderFile('b.hooks.jsonl', 2 * HOUR);

    const { lines } = await report();

    expect(lines.map((line) => [line.id, line.movedAt])).toEqual([
      ['both', null],
      ['b', new Date(NOW.getTime() - 2 * HOUR).toISOString()],
      ['a', new Date(NOW.getTime() - 3 * HOUR).toISOString()],
    ]);
  });

  it('never rejects: a folder that cannot be read gives an empty report', async () => {
    const { rmSync } = await import('node:fs');
    rmSync(folder, { recursive: true, force: true });

    expect(await report()).toEqual({ lines: [], olderDaemon: false });
  });

  it('S3b CR-053: an analytics folder that cannot be read still lists the local spool sessions', async () => {
    spoolFile('sp1.hooks.ndjson');
    folderFile('recent.hooks.jsonl', HOUR);
    denied.add(folder);

    expect((await report()).lines).toEqual([
      { id: 'sp1', mode: 'local', project: null, environment: null, lastDeliveryAt: null, movedAt: null, state: null },
    ]);
  });

  it('the doctor prints them under their own section id, `sessions`', async () => {
    spoolFile('sp1.hooks.ndjson');
    folderFile('recent.hooks.jsonl', HOUR);
    const { localDoctorPlan } = await import('../local-doctor.js');

    const sections = await localDoctorPlan(status()).extraSections();

    expect(sections.filter((s) => s.id === 'sessions').map((s) => s.message)).toEqual([
      'sp1 · local folder, not moved yet',
      `recent · local folder, moved ${new Date(NOW.getTime() - HOUR).toISOString()}`,
    ]);
  });

  it('the `sessions` sections belong to the Local analytics group, and to no other', async () => {
    const { localDoctorPlan } = await import('../local-doctor.js');

    const groups = localDoctorPlan(status()).groups.filter((group) => (group.ids as readonly string[]).includes('sessions'));

    expect(groups.map((group) => group.title)).toEqual(['Local analytics']);
  });

  it('reading the local spool leaves the spool root of this process as it was', async () => {
    const { spoolBaseRoot, proxySpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
    spoolFile('sp1.hooks.ndjson');

    const reports = await Promise.all([report(), report()]);

    expect(reports.map(({ lines }) => lines.map((line) => line.id))).toEqual([['sp1'], ['sp1']]);
    // No root is named by the read: the root still follows the CodeMie home, as in a process that starts no plugin.
    const saved = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = join(home, 'another-home');
    try {
      expect(spoolBaseRoot()).toBe(proxySpoolRoot());
    } finally {
      process.env.CODEMIE_HOME = saved;
    }
  });

  it('the per-target last-delivery rows stay as they were', async () => {
    spoolFile('sp1.hooks.ndjson');
    const { localDoctorPlan } = await import('../local-doctor.js');

    const sections = await localDoctorPlan(status()).extraSections();

    expect(sections.filter((s) => s.id === 'local').map((s) => s.message)).toContain('Nothing delivered yet to webhook');
  });
});
