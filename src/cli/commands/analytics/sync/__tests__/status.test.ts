import { describe, expect, it, vi } from 'vitest';

import { SyncIdentityMissingError } from '@/utils/errors.js';

import { formatLogLine } from '../run-sync.js';
import { keptPresence, parseLastFailure, parseLastRun, runStatus } from '../status.js';
import type { StatusDeps } from '../status.js';
import type { JobCommand, JobState, Scheduler } from '../scheduler/index.js';
import type { SyncSettings } from '../types.js';

const NOW = new Date('2026-10-29T12:00:00.000Z');

const BASE_SETTINGS: SyncSettings = {
  webhookUrl: 'https://hooks.example.invalid/abc?sig=SUPERSECRET123',
  format: 'json',
  includeExternal: 'windows',
  at: '03:00',
  lookbackDays: 7,
};

const GIT_SETTINGS: SyncSettings = {
  format: 'json',
  includeExternal: 'windows',
  at: '03:00',
  lookbackDays: 7,
  git: {
    repoUrl: 'https://git-user:SUPERSECRET123@git.example.invalid/team/analytics.git',
  },
};

/** A scheduler stub whose `query()` reports the given state; the other methods are never used by status. */
function schedulerStub(state: JobState): Scheduler {
  return {
    preflight: async () => undefined,
    register: async () => ({}),
    unregister: async () => ({ removed: false }),
    query: async () => state,
    exists: async () => 'present',
  };
}

interface Harness {
  deps: StatusDeps;
  printed: string[];
}

function makeDeps(overrides: Partial<StatusDeps> = {}): Harness {
  const printed: string[] = [];

  const deps: StatusDeps = {
    loadSettings: async () => BASE_SETTINGS,
    schedulerFor: () => schedulerStub('enabled'),
    readSettingsRaw: async () => null,
    readLog: async () => null,
    readMarker: async () => null,
    reductionStatus: async () => 'off globally',
    readEmailMarker: async () => null,
    resolveIdentity: async () => 'new@example.com',
    now: () => NOW,
    print: (line: string): void => {
      printed.push(line);
    },
    ...overrides,
  };

  return { deps, printed };
}

function lineStarting(printed: string[], label: string): string {
  const line = printed.find((l) => l.trim().startsWith(label));
  expect(line, `no "${label}" line`).toBeDefined();
  return line as string;
}

describe('parseLastRun', () => {
  it('returns null for an empty log', () => {
    expect(parseLastRun('', 'webhook')).toBeNull();
  });

  it('returns null when no line matches the run-log format', () => {
    const log = ['some legacy collector line', 'Error: boom\n    at Object.<anonymous>'].join('\n');
    expect(parseLastRun(log, 'webhook')).toBeNull();
  });

  it('parses an "ok sent" line as the webhook\'s when it carries no target suffix', () => {
    const log = '2026-10-29T03:00:05.000Z ok sent codemie-analytics-jane-2026-10-29.report.json 1234';
    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'ok sent codemie-analytics-jane-2026-10-29.report.json 1234',
    });
  });

  it('parses a "skip" line', () => {
    const log = '2026-10-29T03:00:05.000Z skip no sessions in window 2026-10-22..2026-10-29 target=webhook';
    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'skip no sessions in window 2026-10-22..2026-10-29',
    });
  });

  it('parses a "fail <category>" line', () => {
    const log = '2026-10-29T03:00:05.000Z fail send webhook returned 500 target=webhook';
    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'fail send webhook returned 500',
    });
  });

  it('ignores unrelated lines mixed in around a matching one', () => {
    const log = [
      'legacy collector: synced 3 sessions',
      '2026-10-29T03:00:05.000Z ok sent report.json 1234',
      'Error: stack trace noise',
      '    at somewhere.ts:12',
    ].join('\n');

    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'ok sent report.json 1234',
    });
  });

  it('takes the last matching line when several match', () => {
    const log = [
      '2026-10-28T03:00:05.000Z ok sent report-28.json 1000 target=webhook',
      '2026-10-29T03:00:05.000Z ok sent report-29.json 2000 target=webhook',
      '2026-10-29T03:00:05.000Z ok sent report-29.json 2000 target=webhook',
    ].join('\n');

    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'ok sent report-29.json 2000',
    });
  });

  it('strips the "target=" suffix from the outcome and does not leak it into display text', () => {
    const log = '2026-10-29T03:00:05.000Z ok sent report.json 1234 target=git';
    expect(parseLastRun(log, 'git')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'ok sent report.json 1234',
    });
  });

  it('ignores a line belonging to a different target', () => {
    const log = '2026-10-29T03:00:05.000Z ok sent report.json 1234 target=git';
    expect(parseLastRun(log, 'webhook')).toBeNull();
  });

  it('shows the webhook\'s last run as the legacy line, and the git\'s last failure as the second line', () => {
    const log = [
      '2026-10-28T03:00:05.000Z ok sent legacy-report.json 999',
      '2026-10-29T03:00:05.000Z fail send auth failed: invalid credentials target=git',
    ].join('\n');

    expect(parseLastRun(log, 'webhook')).toEqual({
      at: '2026-10-28T03:00:05.000Z',
      outcome: 'ok sent legacy-report.json 999',
    });
    expect(parseLastFailure(log, 'git')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'fail send auth failed: invalid credentials',
    });
  });
});

describe('run-log attribution', () => {
  it('attributes the last failure to git for a multi-line git error formatted by run-sync (CR-007)', () => {
    const line = formatLogLine(
      new Date('2026-10-29T03:00:05.000Z'),
      'fail',
      "send remote: denied\n ! [remote rejected] HEAD -> main\nerror: failed to push some refs",
      'git'
    );
    const log = ['2026-10-28T03:00:05.000Z ok sent legacy.json 9', line].join('\n');

    expect(parseLastFailure(log, 'git')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'fail send remote: denied | ! [remote rejected] HEAD -> main | error: failed to push some refs',
    });
    expect(parseLastRun(log, 'webhook')?.outcome).toBe('ok sent legacy.json 9');
  });

  it('counts an untargeted run-wide setup failure for every target (CR-009)', () => {
    const log = '2026-10-29T03:00:05.000Z fail setup No sync identity could be resolved';

    expect(parseLastFailure(log, 'git')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'fail setup No sync identity could be resolved',
    });
    expect(parseLastRun(log, 'webhook')?.outcome).toBe('fail setup No sync identity could be resolved');
  });

  it('keeps an untargeted legacy send failure as the webhook\'s only', () => {
    const log = '2026-10-29T03:00:05.000Z fail send HTTP 500';

    expect(parseLastFailure(log, 'git')).toBeNull();
    expect(parseLastFailure(log, 'webhook')?.outcome).toBe('fail send HTTP 500');
  });
});

describe('parseLastFailure', () => {
  it('returns null when the target has no failure line', () => {
    const log = '2026-10-29T03:00:05.000Z ok sent report.json 1234 target=git';
    expect(parseLastFailure(log, 'git')).toBeNull();
  });

  it('takes the last matching failure when several match', () => {
    const log = [
      '2026-10-28T03:00:05.000Z fail send first failure target=git',
      '2026-10-29T03:00:05.000Z fail send second failure target=git',
    ].join('\n');

    expect(parseLastFailure(log, 'git')).toEqual({
      at: '2026-10-29T03:00:05.000Z',
      outcome: 'fail send second failure',
    });
  });

  it('a delivery with a part not built is the last failure, printed as failed with what was sent', async () => {
    const outcome = 'fail export JSON report not built, the marker stays and the next run tries it again: boom (sent 2 files 2048)';
    const log = ['2026-10-28T03:00:05.000Z ok sent report.json 1234 target=git', `2026-10-29T03:00:05.000Z ${outcome} target=git`].join('\n');

    expect(parseLastFailure(log, 'git')).toEqual({ at: '2026-10-29T03:00:05.000Z', outcome });
    const { deps, printed } = makeDeps({ loadSettings: async () => GIT_SETTINGS, readLog: async () => log });
    await runStatus(deps);
    expect(lineStarting(printed, 'Last failure:')).toBe(
      '  Last failure:          2026-10-29T03:00:05.000Z — failed (export JSON report not built, the marker stays and the next run tries it again: boom (sent 2 files 2048))'
    );
  });
});

describe('runStatus', () => {
  it('reports "not installed" with the install command and exits 0 when there are no settings', async () => {
    const { deps, printed } = makeDeps({ loadSettings: async () => null });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toMatch(/not installed/i);
    expect(output).toContain('codemie analytics sync install --webhook <url>');
  });

  it('a settings file holding only the names a refused uninstall kept: names the left job and the uninstall, no install hint', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => null,
      readSettingsRaw: async () => JSON.stringify({ taskName: 'team-sync', taskNames: ['team-sync'] }),
      schedulerFor: () => ({ ...schedulerStub('enabled'), command: async () => null }),
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    expect(printed).toEqual([
      'Analytics sync is not installed.',
      '  The OS job team-sync was left by an uninstall the OS refused; run `codemie analytics sync uninstall` again.',
    ]);
  });

  it('a name-only file: a kept job that is gone gets the install hint, one whose presence is unknown the unchecked line', async () => {
    const NOT_INSTALLED = 'Analytics sync is not installed.';
    const HINT = '  No sync target configured. Run: codemie analytics sync install --webhook <url> or --git-repo <url>';
    const status = async (presence: 'absent' | 'unknown'): Promise<string[]> => {
      const { deps, printed } = makeDeps({
        loadSettings: async () => null,
        readSettingsRaw: async () => JSON.stringify({ taskName: 'team-sync', taskNames: ['team-sync'] }),
        schedulerFor: () => ({ ...schedulerStub('disabled'), exists: async () => presence, command: async () => null }),
      });
      expect(await runStatus(deps)).toBe(0);
      return printed;
    };

    expect(await status('absent')).toEqual([NOT_INSTALLED, HINT]);
    expect(await status('unknown')).toEqual([
      NOT_INSTALLED,
      '  The OS job team-sync could not be checked and may still be registered; run `codemie analytics sync uninstall` again.',
    ]);
  });

  it('a name-only file with a job left and one unchecked: a line for each', async () => {
    const presence: Record<string, 'present' | 'unknown'> = { 'team-sync': 'present', 'old-sync': 'unknown' };
    const { deps, printed } = makeDeps({
      loadSettings: async () => null,
      readSettingsRaw: async () => JSON.stringify({ taskName: 'team-sync', taskNames: ['team-sync', 'old-sync'] }),
      schedulerFor: (name) => ({ ...schedulerStub('disabled'), exists: async () => presence[name], command: async () => null }),
    });

    expect(await runStatus(deps)).toBe(0);
    expect(printed).toEqual([
      'Analytics sync is not installed.',
      '  The OS job team-sync was left by an uninstall the OS refused; run `codemie analytics sync uninstall` again.',
      '  The OS job old-sync could not be checked and may still be registered; run `codemie analytics sync uninstall` again.',
    ]);
  });

  it("a name-only file whose kept names run another home's sync and another program: neither listed, the install hint", async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const commands: Record<string, JobCommand> = {
        'team-sync': { node: '/n', entry: '/e/codemie.js', args: ['analytics', 'sync', 'run', '--scheduled'], env: { CODEMIE_HOME: '/homes/b/.codemie' } },
        backup: { node: '/usr/bin/python3', entry: '/opt/backup/run.py', args: ['--nightly'], env: {} },
      };
      const { deps, printed } = makeDeps({
        loadSettings: async () => null,
        readSettingsRaw: async () => JSON.stringify({ taskName: 'team-sync', taskNames: ['team-sync', 'backup'] }),
        schedulerFor: (name) => ({ ...schedulerStub('enabled'), command: async () => commands[name] ?? null }),
      });

      expect(await runStatus(deps)).toBe(0);
      expect(printed).toEqual([
        'Analytics sync is not installed.',
        '  No sync target configured. Run: codemie analytics sync install --webhook <url> or --git-repo <url>',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a raw file that loads as null and holds more than the names: the install hint', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => null,
      readSettingsRaw: async () => JSON.stringify({ taskName: 'team-sync', webhookUrl: '' }),
      schedulerFor: () => ({ ...schedulerStub('enabled'), command: async () => null }),
    });

    expect(await runStatus(deps)).toBe(0);
    expect(printed).toEqual([
      'Analytics sync is not installed.',
      '  No sync target configured. Run: codemie analytics sync install --webhook <url> or --git-repo <url>',
    ]);
  });

  it('fails with a redacted message and a non-zero exit when settings are invalid', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => {
        throw new Error('Sync settings is not valid JSON. sig=SUPERSECRET123');
      },
    });

    const code = await runStatus(deps);

    expect(code).toBe(1);
    const output = printed.join('\n');
    expect(output).not.toContain('SUPERSECRET123');
  });

  it('reports "disabled" and tells the user to run install again when the OS job is not enabled', async () => {
    const { deps, printed } = makeDeps({ schedulerFor: () => schedulerStub('disabled') });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toMatch(/disabled/i);
    expect(output).toMatch(/install again/i);
    expect(output).toContain('--webhook <url>');
    expect(output).toContain('--git-repo <url>');
  });

  it('explains an "unchecked" OS job state instead of printing the bare word', async () => {
    const { deps, printed } = makeDeps({ schedulerFor: () => schedulerStub('unchecked') });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    expect(printed).toContain('Analytics sync: unchecked');
    const output = printed.join('\n');
    expect(output).toMatch(/could not be checked/i);
    expect(output).not.toMatch(/install again/i);
  });

  it('shows run time, lookback, policy, webhook host only, last run and last send when enabled', async () => {
    const { deps, printed } = makeDeps({
      readLog: async () => '2026-10-29T03:00:05.000Z ok sent report.json 1234',
      readMarker: async () => new Date('2026-10-28T03:00:07.000Z'),
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toMatch(/enabled/i);
    expect(output).toContain('03:00');
    expect(output).toContain('7 days');
    expect(output).toContain('windows');
    expect(output).toContain('hooks.example.invalid');
    expect(output).not.toContain('sig=');
    expect(output).not.toContain('SUPERSECRET123');
    expect(lineStarting(printed, 'Last run:')).toMatch(/2026-10-29T03:00:05\.000Z — sent \(report\.json 1234\)/);
    expect(lineStarting(printed, 'Last successful send:')).toMatch(/2026-10-28T03:00:07\.000Z$/);
  });

  it('shows "never" for the last run when the log is missing', async () => {
    const { deps, printed } = makeDeps({
      readLog: async () => null,
      readMarker: async () => new Date('2026-10-28T03:00:07.000Z'),
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    expect(lineStarting(printed, 'Last run:')).toMatch(/never$/);
    expect(lineStarting(printed, 'Last successful send:')).not.toMatch(/never/);
  });

  it('shows "never" for the last run when the log has no matching line', async () => {
    const { deps, printed } = makeDeps({
      readLog: async () => 'garbage, not a run log line',
      readMarker: async () => new Date('2026-10-28T03:00:07.000Z'),
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    expect(lineStarting(printed, 'Last run:')).toMatch(/never$/);
  });

  it('shows "never" for the last successful send when the marker is absent', async () => {
    const { deps, printed } = makeDeps({
      readLog: async () => '2026-10-29T03:00:05.000Z skip no sessions in window x',
      readMarker: async () => null,
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    expect(lineStarting(printed, 'Last successful send:')).toMatch(/never$/);
    expect(lineStarting(printed, 'Last run:')).not.toMatch(/never/);
  });

  it('reports an unreadable marker instead of rejecting', async () => {
    const { deps, printed } = makeDeps({
      readMarker: async () => {
        throw Object.assign(new Error('EACCES: analytics-last-sent'), { code: 'EACCES' });
      },
    });

    await expect(runStatus(deps)).resolves.toBe(0);
    expect(lineStarting(printed, 'Last successful send:')).toMatch(/unknown \(EACCES: analytics-last-sent\)/);
  });

  it('shows the explicit lookback (not "default") when it was set', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => ({ ...BASE_SETTINGS, lookbackDays: 14 }),
    });

    await runStatus(deps);

    expect(printed.join('\n')).toContain('14 days');
  });

  it('shows the default lookback label when lookbackDays is omitted', async () => {
    const { webhookUrl, format, includeExternal, at } = BASE_SETTINGS;
    const { deps, printed } = makeDeps({
      loadSettings: async () => ({ webhookUrl, format, includeExternal, at }),
    });

    await runStatus(deps);

    expect(printed.join('\n')).toContain('7 days (default)');
  });

  it('shows the git target\'s repository (redacted), branch, path, last successful push and last failure', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => GIT_SETTINGS,
      readLog: async () => '2026-10-29T03:00:05.000Z fail send auth failed target=git',
      readMarker: async (target) =>
        target === 'git' ? new Date('2026-10-28T03:00:07.000Z') : null,
    });

    const code = await runStatus(deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).not.toContain('SUPERSECRET123');
    expect(lineStarting(printed, 'Repository:')).toContain('git.example.invalid/team/analytics.git');
    expect(lineStarting(printed, 'Repository:')).not.toContain('git-user');
    expect(lineStarting(printed, 'Branch:')).toContain('default');
    expect(lineStarting(printed, 'Path:')).toBeDefined();
    expect(lineStarting(printed, 'Last successful push:')).toMatch(/2026-10-28T03:00:07\.000Z$/);
    expect(lineStarting(printed, 'Last failure:')).toMatch(/fail.*auth failed/i);
  });

  it('shows the configured git branch and path instead of the defaults', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => ({
        ...GIT_SETTINGS,
        git: { ...GIT_SETTINGS.git!, branch: 'release', path: 'team/analytics' },
      }),
    });

    await runStatus(deps);

    expect(lineStarting(printed, 'Branch:')).toContain('release');
    expect(lineStarting(printed, 'Path:')).toContain('team/analytics');
  });

  it('shows "never" for the git last failure when the log has none', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => GIT_SETTINGS,
      readLog: async () => '2026-10-29T03:00:05.000Z ok sent report.json 1234 target=git',
    });

    await runStatus(deps);

    expect(lineStarting(printed, 'Last failure:')).toMatch(/never$/);
  });

  it('shows an untargeted setup failure as the git last failure on a git-only install (CR-009)', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => GIT_SETTINGS,
      readLog: async () => '2026-10-29T03:00:05.000Z fail setup No sync identity could be resolved',
    });

    await runStatus(deps);

    expect(lineStarting(printed, 'Last failure:')).not.toMatch(/never$/);
    expect(lineStarting(printed, 'Last failure:')).toMatch(/2026-10-29T03:00:05\.000Z.*setup/);
  });

  it('prints one level word per target, the same as the doctor row: a failed run is error, a fresh sent run ok', async () => {
    const failed = makeDeps({
      loadSettings: async () => ({ ...BASE_SETTINGS, git: GIT_SETTINGS.git }),
      readLog: async () => '2026-10-29T03:00:05.000Z fail send HTTP 500 target=webhook\n2026-10-29T03:00:06.000Z ok sent r.json 9 target=git',
    });
    await runStatus(failed.deps);
    expect(lineStarting(failed.printed, 'Webhook health:')).toMatch(/health:\s+error\b/);
    expect(lineStarting(failed.printed, 'Repository health:')).toMatch(/health:\s+ok\b/);
  });

  it('grades git from its last run, not only its last failure: a skipped last run is warn', async () => {
    const { deps, printed } = makeDeps({
      loadSettings: async () => GIT_SETTINGS,
      readLog: async () => '2026-10-29T03:00:06.000Z skip nothing new target=git',
    });
    await runStatus(deps);
    expect(lineStarting(printed, 'Repository health:')).toMatch(/health:\s+warn\b/);
  });

  it('no run yet: unknown before the first scheduled run, warn after it', async () => {
    const before = makeDeps({ settingsMtime: async () => new Date('2026-10-29T11:00:00.000Z') });
    await runStatus(before.deps);
    expect(lineStarting(before.printed, 'Webhook health:')).toMatch(/health:\s+unknown\b/);
    const after = makeDeps({ settingsMtime: async () => new Date('2026-10-20T11:00:00.000Z') });
    await runStatus(after.deps);
    expect(lineStarting(after.printed, 'Webhook health:')).toMatch(/health:\s+warn\b/);
  });

  it('omits the webhook lines when only the git target is configured', async () => {
    const { deps, printed } = makeDeps({ loadSettings: async () => GIT_SETTINGS });

    await runStatus(deps);

    const output = printed.join('\n');
    expect(output).not.toContain('Webhook:');
    expect(output).not.toContain('Last run:');
    expect(output).not.toContain('Last successful send:');
  });
});

describe('runStatus — the lines of the machine\'s collection', () => {
  it('prints them right after the first line, with the job of the saved name', async () => {
    const job = schedulerStub('enabled');
    const { deps, printed } = makeDeps({
      schedulerFor: () => job,
      collectionLines: async (context) => [
        context.job === job ? 'Mode: local — delivers the OTLP files of /h/analytics/sessions beside the JSON report' : 'another job',
        '  Sync email:            dev@example.com',
      ],
    });

    expect(await runStatus(deps)).toBe(0);
    expect(printed.slice(0, 3)).toEqual([
      'Analytics sync: enabled',
      'Mode: local — delivers the OTLP files of /h/analytics/sessions beside the JSON report',
      '  Sync email:            dev@example.com',
    ]);
  });
});

describe('runStatus — a change of the sync email', () => {
  const NOTE = '  Note: sync email changed from old@example.com to new@example.com: the sessions of the lookback go out under new@example.com too';
  const deliveredUnderOld = async () => ({ email: 'old@example.com' });

  it('a webhook-only machine prints the note while the last delivery\'s email differs from the one resolved now', async () => {
    const { deps, printed } = makeDeps({ readEmailMarker: deliveredUnderOld });

    expect(await runStatus(deps)).toBe(0);
    expect(printed.at(-1)).toBe(NOTE);
  });

  it('a local machine prints the note beside its Sync email row', async () => {
    const { deps, printed } = makeDeps({
      readEmailMarker: deliveredUnderOld,
      collectionLines: async () => ['Mode: local — delivers the OTLP files of /h/analytics/sessions beside the JSON report', '  Sync email:            new@example.com'],
    });

    expect(await runStatus(deps)).toBe(0);
    expect(printed).toContain('  Sync email:            new@example.com');
    expect(printed.at(-1)).toBe(NOTE);
  });

  it.each([
    ['a delivery under the new email (case aside)', async () => ({ email: 'New@Example.com' })],
    ['no marker', async () => null],
  ])('%s → no note', async (_case, readEmailMarker) => {
    const { deps, printed } = makeDeps({ readEmailMarker });

    expect(await runStatus(deps)).toBe(0);
    expect(printed.some((line) => line.includes('sync email changed'))).toBe(false);
  });

  it('no sync email resolves now → no note, status still answers 0', async () => {
    const { deps, printed } = makeDeps({
      readEmailMarker: deliveredUnderOld,
      resolveIdentity: async () => {
        throw new SyncIdentityMissingError();
      },
    });

    expect(await runStatus(deps)).toBe(0);
    expect(printed.some((line) => line.includes('Note:') || line.includes('sync email changed'))).toBe(false);
  });
});

describe('keptPresence', () => {
  const RAW = JSON.stringify({ taskName: 'a-sync', taskNames: ['a-sync', 'b-sync'] });
  const aggregate = (presence: Record<string, 'present' | 'absent' | 'unknown'>, raw: string | null = RAW) =>
    keptPresence(
      makeDeps({ schedulerFor: (name) => ({ ...schedulerStub('disabled'), exists: async () => presence[name], command: async () => null }) }).deps,
      raw,
    );

  it('is absent when no name is kept', async () => {
    expect(await aggregate({}, null)).toBe('absent');
  });
  it('is present when any kept job is present, even beside an unknown one', async () => {
    expect(await aggregate({ 'a-sync': 'unknown', 'b-sync': 'present' })).toBe('present');
  });
  it('is unknown when none is present and any cannot be told', async () => {
    expect(await aggregate({ 'a-sync': 'absent', 'b-sync': 'unknown' })).toBe('unknown');
  });
  it('is absent when every kept job is absent', async () => {
    expect(await aggregate({ 'a-sync': 'absent', 'b-sync': 'absent' })).toBe('absent');
  });
  it('bounds every scheduler probe below the health deadline', async () => {
    const exists = vi.fn(async () => 'absent' as const);
    const command = vi.fn(async () => null);
    await keptPresence(makeDeps({ schedulerFor: () => ({ ...schedulerStub('disabled'), exists, command }) }).deps, RAW);
    expect(command).toHaveBeenCalledWith(3000);
    expect(exists).toHaveBeenCalledWith(3000);
  });
});
