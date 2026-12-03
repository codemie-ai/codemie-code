/**
 * The local analytics mode through the real CLI: what `proxy doctor` shows a local machine, and what the commands the
 * mode refuses leave on disk.
 *
 * Drives the built `bin/codemie.js` in private CODEMIE_HOME / user-home directories. No proxy daemon is started and the
 * OS scheduler is only read: the doctor asks it for a job name made up for the test, and every refusal fails before it
 * is reached. The developer's real ~/.codemie, ~/.claude and shared proxy are never touched.
 *
 * Requires dist/ built. Run: npx vitest run --project cli tests/integration/local-analytics-cli.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  describeRun,
  expectExit,
  realDir,
  runIsolatedCli,
  snapshotDir,
  type IsolatedHomes,
  type IsolatedRunResult,
} from '../helpers/isolated-cli.js';
import {
  assertLocalModeBuild,
  freshHomes,
  localModeSettings,
  primeTemplateHome,
  writeSyncSettings,
} from '../helpers/local-analytics.js';

const SYNC_UNINSTALL = 'codemie analytics sync uninstall';
const SYNC_INSTALL = 'codemie analytics sync install';
const NEWEST = new Date('2026-11-20T10:00:00.000Z');

let sandbox: string;
let templateHome: string;

const skipLogs = (rel: string): boolean => rel === 'logs' || rel.startsWith('logs/');

/**
 * The user home as the commands leave it. Every CLI process makes an empty `~/.codemie/logs` there on start-up
 * (`src/mcp/proxy-logger.ts` resolves it from the OS home, not from CODEMIE_HOME), whatever the command does. Only
 * that `~/.codemie/logs` subtree is left out (the CLI's own log files): any other entry under `~/.codemie` still
 * shows up, as does every client file and setting.
 */
function snapshotUserHome(userHome: string): string[] {
  const entries = snapshotDir(userHome, (rel) => rel === '.codemie/logs' || rel.startsWith('.codemie/logs/'));
  const rest = entries.filter((entry) => entry.startsWith('.codemie/'));
  // Dropped together with its logs directory, and only while nothing else lives in it.
  return rest.length === 0 ? entries.filter((entry) => entry !== '.codemie') : entries;
}

function run(homes: IsolatedHomes, args: string[]): IsolatedRunResult {
  return runIsolatedCli(homes, args, { cwd: sandbox, timeoutMs: 60_000 });
}

/** Everything a run printed, both streams. */
const printed = (result: IsolatedRunResult): string => `${result.stdout}\n${result.stderr}`;

describe('local analytics mode — through the real CLI', () => {
  beforeAll(() => {
    assertLocalModeBuild();
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-cli-')));
    templateHome = primeTemplateHome(sandbox);
  }, 60_000);

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  describe('proxy doctor', () => {
    interface DoctorRow {
      id: string;
      status: string;
      message: string;
      hint?: string;
    }

    /** The `local` rows of `proxy doctor --json`; the exit code follows every section, so only a run that answered counts. */
    function localRows(homes: IsolatedHomes): DoctorRow[] {
      const result = run(homes, ['proxy', 'doctor', '--json']);
      expect(result.error, describeRun(result)).toBeUndefined();
      expect([0, 1], describeRun(result)).toContain(result.status);
      const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as { sections: DoctorRow[] };
      return report.sections.filter((section) => section.id === 'local');
    }

    /** The text of `proxy doctor`, as a person reads it. */
    function doctorText(homes: IsolatedHomes): string {
      const result = run(homes, ['proxy', 'doctor']);
      expect(result.error, describeRun(result)).toBeUndefined();
      expect([0, 1], describeRun(result)).toContain(result.status);
      return printed(result);
    }

    function expectNoRefusedCommand(output: string): void {
      expect(output).not.toMatch(/proxy connect/i);
      expect(output).not.toMatch(/proxy disconnect/i);
    }

    // @case local-analytics-mode_TC_011
    it('shows the stored sessions, the job and the last delivery of a local machine, each problem with a hint that names no refused command', () => {
      // A job name made up for this test: the doctor's read of the OS scheduler can match no real job.
      const taskName = `CodeMieDoctorTest${randomBytes(4).toString('hex')}`;
      const homes = freshHomes(sandbox, 'tc011', templateHome);
      const missingNode = join(sandbox, 'tc011', 'no-such-node');
      const missingEntry = join(sandbox, 'tc011', 'no-such-codemie.js');
      writeSyncSettings(homes.codemieHome, localModeSettings({ taskName, localJob: { node: missingNode, entry: missingEntry } }));
      const folder = join(homes.codemieHome, 'analytics', 'sessions');
      expect(existsSync(folder), 'no analytics folder yet').toBe(false);

      // First run: no analytics folder, a job nobody registered that points at a Node and a CLI that are gone, no run log.
      const rows = localRows(homes);
      const first = doctorText(homes);

      expect(rows.map((row) => row.message)).toEqual([
        `Local analytics folder is missing (${folder})`,
        `Scheduled job ${taskName}: not registered or disabled`,
        `The scheduled job points at a missing Node or CLI (${missingNode})`,
        `The scheduled job points at a missing Node or CLI (${missingEntry})`,
        'Last run (webhook): never',
        'Nothing delivered yet to webhook',
      ]);
      expect(rows.map((row) => row.status)).toEqual(['warn', 'error', 'error', 'error', 'info', 'info']);
      for (const problem of rows.filter((row) => row.status === 'warn' || row.status === 'error')) {
        expect(problem.hint, `${problem.message} has a hint`).toBeDefined();
        expect(problem.hint).toContain(SYNC_INSTALL);
      }
      expect(first).toContain('Local analytics:');
      expect(first).toContain(`Local analytics folder is missing (${folder})`);
      expect(first).toContain(`Scheduled job ${taskName}: not registered or disabled`);
      expect(first).toContain('Nothing delivered yet to webhook');
      expectNoRefusedCommand(first);
      expectNoRefusedCommand(JSON.stringify(rows));

      // Second run: a folder of two sessions, a failed last run in the run log, a delivery marker that cannot be read.
      mkdirSync(folder, { recursive: true });
      for (const name of ['s1.hooks.jsonl', 's2.hooks.jsonl']) {
        writeFileSync(join(folder, name), '{}\n');
        utimesSync(join(folder, name), NEWEST, NEWEST);
      }
      mkdirSync(join(homes.codemieHome, 'logs'), { recursive: true });
      writeFileSync(
        join(homes.codemieHome, 'logs', 'analytics-sync.log'),
        '2026-11-26T03:00:05.000Z fail send webhook returned 500 target=webhook\n'
      );
      // A directory where the marker file belongs: reading it fails, as an unreadable file does.
      mkdirSync(join(homes.codemieHome, 'analytics-last-sent'));
      // The job's Node and CLI exist now, so the only job row left is the unregistered job.
      writeSyncSettings(homes.codemieHome, localModeSettings({ taskName, localJob: { node: process.execPath, entry: resolve('./bin/codemie.js') } }));

      const seeded = localRows(homes);
      const second = doctorText(homes);

      expect(seeded.map((row) => row.message)).toEqual([
        `Local analytics folder: 2 sessions, newest ${NEWEST.toISOString()}`,
        `Scheduled job ${taskName}: not registered or disabled`,
        'Last run (webhook): 2026-11-26T03:00:05.000Z — failed (send webhook returned 500)',
        expect.stringMatching(/^Last delivery to webhook: unknown \(.+\)$/),
      ]);
      expect(seeded.map((row) => row.status)).toEqual(['ok', 'error', 'warn', 'warn']);
      expect(seeded[1].hint).toContain(SYNC_INSTALL);
      expect(seeded[2].hint, 'the failed run names the run command').toContain('codemie analytics sync run');
      expect(seeded[3].hint, 'the unreadable marker names the file to remove').toMatch(/Remove the delivery marker \(`analytics-last-sent\*`/);
      expect(second).toContain(`Local analytics folder: 2 sessions, newest ${NEWEST.toISOString()}`);
      expect(second).toContain('failed (send webhook returned 500)');
      expectNoRefusedCommand(second);
      expectNoRefusedCommand(JSON.stringify(seeded));
    }, 180_000);
  });

  describe('a refused command', () => {
    const PROFILE = 'refusal-test-profile';
    const REFUSAL = `This machine runs the local analytics mode of \`codemie analytics sync\`. Run \`${SYNC_UNINSTALL}\` first.`;
    const UNPARSABLE_CLAUDE_SETTINGS = '{ "env": { not json';

    interface Row {
      name: string;
      args: string[];
      /** Prepares the homes of a machine in the local mode for this row, after the settings are written. */
      prepare?: (homes: IsolatedHomes) => void;
      /** Every text the refusal puts on screen. */
      expected: string[];
    }

    const rows: Row[] = [
      {
        name: 'sync install, a CLI profile present',
        args: ['analytics', 'sync', 'install', '--webhook', 'https://hooks.example.invalid/analytics?sig=FAKE'],
        prepare: ({ codemieHome }) =>
          writeFileSync(
            join(codemieHome, 'codemie-cli.config.json'),
            JSON.stringify({
              version: 2,
              activeProfile: PROFILE,
              profiles: { [PROFILE]: { name: PROFILE, provider: 'ai-run-sso', baseUrl: 'https://refusal-test.invalid/code-assistant-api' } },
            })
          ),
        expected: [
          'Install failed:',
          `has a CodeMie CLI profile (${PROFILE})`,
          'Delete the profile',
          `run \`${SYNC_UNINSTALL}\` to leave the local mode`,
        ],
      },
      { name: 'proxy connect', args: ['proxy', 'connect'], expected: [REFUSAL] },
      { name: 'proxy disconnect', args: ['proxy', 'disconnect'], expected: [REFUSAL] },
      { name: 'proxy start --profile', args: ['proxy', 'start', '--profile', 'other'], expected: [REFUSAL] },
      { name: 'proxy restart --profile', args: ['proxy', 'restart', '--profile', 'other'], expected: [REFUSAL] },
      {
        name: 'sync uninstall, Claude Code settings that do not parse',
        args: ['analytics', 'sync', 'uninstall'],
        prepare: ({ userHome }) => {
          mkdirSync(join(userHome, '.claude'), { recursive: true });
          writeFileSync(join(userHome, '.claude', 'settings.json'), UNPARSABLE_CLAUDE_SETTINGS);
        },
        expected: ['Uninstall failed:', 'is not valid JSON and was not changed'],
      },
    ];

    // @case local-analytics-mode_TC_013
    it.each(rows)('$name exits non-zero, names the way out and changes nothing on disk', ({ name, args, prepare, expected }) => {
      const homes = freshHomes(sandbox, `tc013-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, templateHome);
      writeSyncSettings(homes.codemieHome, localModeSettings());
      prepare?.(homes);
      const settingsBefore = readFileSync(join(homes.codemieHome, 'analytics-sync.json'), 'utf-8');
      const homeBefore = snapshotDir(homes.codemieHome, skipLogs);
      const userBefore = snapshotUserHome(homes.userHome);
      const claudeSettings = join(homes.userHome, '.claude', 'settings.json');
      const claudeBefore = existsSync(claudeSettings) ? readFileSync(claudeSettings, 'utf-8') : null;

      const result = run(homes, args);

      expectExit(result, 1);
      for (const text of expected) expect(printed(result), describeRun(result)).toContain(text);
      expect(snapshotDir(homes.codemieHome, skipLogs), 'CODEMIE_HOME unchanged: no setting, job file, marker or daemon').toEqual(homeBefore);
      expect(snapshotUserHome(homes.userHome), 'user home unchanged: no client hook or setting').toEqual(userBefore);
      expect(readFileSync(join(homes.codemieHome, 'analytics-sync.json'), 'utf-8')).toBe(settingsBefore);
      expect(existsSync(claudeSettings) ? readFileSync(claudeSettings, 'utf-8') : null).toBe(claudeBefore);
      expect(existsSync(join(homes.codemieHome, 'proxy-daemon.json')), 'no daemon was started').toBe(false);
    }, 120_000);
  });
});
