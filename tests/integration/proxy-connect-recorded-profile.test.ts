/**
 * `codemie proxy connect` profile choice when the connection record names a profile other than the active one — real CLI.
 *
 * Drives the built `bin/codemie.js` on a private CODEMIE_HOME and HOME, so the real `~/.codemie` and `~/.claude` are
 * never read or written. No CodeMie login is used: every profile points at an unroutable loopback address, so each
 * run stops at the SSO check, which names the profile connect chose. That check comes before any daemon start,
 * background destination write or client configuration write. Runs that need a terminal go through node-pty, loaded
 * lazily as the zsh completion suite does. Skipped on Windows.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeRun,
  expectExit,
  isolatedEnv,
  realDir,
  runIsolatedCli,
  snapshotDir,
  type IsolatedHomes,
} from '../helpers/isolated-cli.js';
import type { PtySession } from '../helpers/pty-session.js';

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'codemie.js');
// Nothing listens on port 9 of the loopback address and no login is stored for it: the SSO check stops every run.
const LOOPBACK = 'http://127.0.0.1:9';
const WAIT_MS = 20_000;
const PTY_TEST_MS = 60_000;
const CTRL_C_WAIT_MS = 5_000;

const ssoProfile = (name: string, project: string) => ({
  name,
  provider: 'ai-run-sso',
  baseUrl: `${LOOPBACK}/${name}/code-assistant-api`,
  codeMieUrl: LOOPBACK,
  codeMieProject: project,
});

const PROFILES = {
  work: ssoProfile('work', 'work-proj'),
  prod: ssoProfile('prod', 'prod-proj'),
  other: ssoProfile('other', 'other-proj'),
  lite: { name: 'lite', provider: 'litellm', baseUrl: `${LOOPBACK}/litellm`, apiKey: 'unused', model: 'unused' },
};
type ProfileName = keyof typeof PROFILES;

// The note printed after the `Using profile` line when the recorded profile is kept over the active `work`
// (src/cli/commands/proxy/recorded-profile-choice.ts:36).
const HINT = '(from the existing proxy connection; the active profile is "work". To use it: codemie proxy connect --profile work)';
// The SSO check's first stderr line names the profile connect chose (src/cli/commands/proxy/connect-orchestrator.ts:433).
const ssoStop = (profile: string): string => `✗ No active CodeMie session for profile '${profile}'.`;
const SSO_STOP = /No active CodeMie session for profile/;

describe.skipIf(process.platform === 'win32')('proxy connect: the profile over a connection record naming another profile', () => {
  let root = '';
  let homes: IsolatedHomes;
  let cwd = '';
  const open: Array<{ session: PtySession; exited: Promise<void> }> = [];

  const recordPath = (): string => join(homes.codemieHome, 'proxy-connection.json');
  const destinationPath = (): string => join(homes.codemieHome, 'background-destination.json');

  /** Platform config locations under the private HOME, so no VS Code, Claude Desktop or Claude Code file is touched. */
  const platformEnv = (): Record<string, string> => ({
    XDG_CONFIG_HOME: join(homes.userHome, '.config'),
    APPDATA: join(homes.userHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(homes.userHome, 'AppData', 'Local'),
    DO_NOT_TRACK: '1',
    npm_config_update_notifier: 'false',
  });

  function seed(opts: { profiles: ProfileName[]; active: ProfileName; recorded?: ProfileName; destination?: boolean }): void {
    writeFileSync(
      join(homes.codemieHome, 'codemie-cli.config.json'),
      JSON.stringify({
        version: 2,
        activeProfile: opts.active,
        profiles: Object.fromEntries(opts.profiles.map((name) => [name, PROFILES[name]])),
        // The current (migrated) shape: a defined workspace keeps migration 007 from hoisting the active profile's
        // project into a shared workspace and stripping codeMieProject from every profile, so each SSO profile
        // owns its project (src/migrations/007-decouple-provider-workspace-config.migration.ts migrate()).
        workspace: {},
      }),
      'utf-8'
    );
    if (opts.recorded) {
      writeFileSync(
        recordPath(),
        JSON.stringify({ version: 1, profile: opts.recorded, clientType: 'claude-code-otlp', updatedAt: '2026-12-01T00:00:00.000Z' }),
        'utf-8'
      );
    }
    if (opts.destination) {
      // A saved project destination (stored-destination.ts: version 1, every string field non-blank, savedAt a number).
      writeFileSync(
        destinationPath(),
        JSON.stringify({
          version: 1,
          project: 'prod-proj',
          environmentUrl: `${LOOPBACK}/prod/code-assistant-api`,
          owner: 'owner@example.com',
          loginUrl: LOOPBACK,
          savedAt: 1764547200000,
        }),
        'utf-8'
      );
    }
  }

  const run = (args: string[]) => runIsolatedCli(homes, args, { cwd, env: platformEnv() });

  const usingLines = (stdout: string): string[] =>
    stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('Using profile:'));

  /** The CLI in a terminal; `exited` resolves when it exits and force-kills it after WAIT_MS. */
  async function startPty(args: string[]): Promise<{ session: PtySession; exited: Promise<void> }> {
    const { spawnPty } = await import('../helpers/pty-session.js');
    const session = spawnPty(process.execPath, [BIN, ...args], {
      cwd,
      env: {
        ...isolatedEnv(),
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        TERM: 'xterm-256color',
        CODEMIE_HOME: homes.codemieHome,
        HOME: homes.userHome,
        USERPROFILE: homes.userHome,
        ...platformEnv(),
      },
    });
    const handle = { session, exited: session.exit(WAIT_MS) };
    open.push(handle);
    return handle;
  }

  beforeEach(() => {
    root = realDir(mkdtempSync(join(tmpdir(), 'codemie-it-recorded-profile-')));
    homes = { codemieHome: realDir(join(root, 'codemie')), userHome: realDir(join(root, 'home')) };
    cwd = realDir(join(root, 'cwd'));
  });

  afterEach(async () => {
    for (const { session, exited } of open.splice(0)) {
      try {
        session.write('\x03');
      } catch {
        /* already exited */
      }
      // Bounded below the hook timeout: a run stuck past Ctrl+C is force-killed by `exited` later.
      await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 5_000))]);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe('without a terminal', () => {
    // @case TC-009
    it.each([
      ['--claude-otlp --yes', ['proxy', 'connect', '--claude-otlp', '--yes']],
      ['--claude-desktop with no terminal and no --yes', ['proxy', 'connect', '--claude-desktop']],
    ])('%s keeps the recorded profile and names the active one after the Using profile line', (_label, args) => {
      seed({ profiles: ['work', 'prod'], active: 'work', recorded: 'prod' });

      const result = run(args);

      expectExit(result, 1);
      expect(usingLines(result.stdout), describeRun(result)).toEqual([`Using profile: prod ${HINT}`]);
      expect(result.stdout).not.toContain('To stop this question');
      expect(result.stderr, describeRun(result)).toContain(ssoStop('prod'));
    });

    // @case TC-011
    it.each([
      { row: 'the active profile is not SSO-backed', profiles: ['lite', 'prod'], active: 'lite', recorded: 'prod', used: 'prod' },
      { row: 'the record names the active profile', profiles: ['work', 'prod'], active: 'work', recorded: 'work', used: 'work' },
      { row: 'no connection record and no saved destination', profiles: ['work', 'prod'], active: 'work', recorded: undefined, used: 'work' },
    ] as Array<{ row: string; profiles: ProfileName[]; active: ProfileName; recorded?: ProfileName; used: string }>)(
      '$row: --claude-otlp --yes uses $used with no hint',
      ({ profiles, active, recorded, used }) => {
        seed({ profiles, active, recorded });

        const result = run(['proxy', 'connect', '--claude-otlp', '--yes']);

        expectExit(result, 1);
        expect(usingLines(result.stdout), describeRun(result)).toEqual([`Using profile: ${used}`]);
        expect(result.stderr, describeRun(result)).toContain(ssoStop(used));
      }
    );

    // @case TC-012
    it('a saved destination keeps the recorded profile and says background analytics still go there', () => {
      seed({ profiles: ['work', 'prod'], active: 'work', recorded: 'prod', destination: true });
      const destinationBefore = readFileSync(destinationPath(), 'utf-8');

      const result = run(['proxy', 'connect', '--claude-otlp', '--yes']);

      expectExit(result, 1);
      expect(usingLines(result.stdout), describeRun(result)).toEqual([
        `Using profile: prod ${HINT} Background analytics still go to the saved destination.`,
      ]);
      expect(result.stderr, describeRun(result)).toContain(ssoStop('prod'));
      expect(readFileSync(destinationPath(), 'utf-8')).toBe(destinationBefore);
    });
  });

  describe('in a terminal', () => {
    // @case TC-010
    it('--profile names a third profile: no list, no note, that profile is used', async () => {
      seed({ profiles: ['work', 'prod', 'other'], active: 'work', recorded: 'prod' });

      const { session } = await startPty(['proxy', 'connect', '--claude-desktop', '--profile', 'other']);

      expect(await session.waitFor(SSO_STOP, WAIT_MS)).toBe(ssoStop('other'));
      const lines = session.lines();
      expect(lines.filter((line) => line.includes('Which profile should connect use?'))).toEqual([]);
      expect(lines.filter((line) => line.startsWith('Using profile:'))).toEqual(['Using profile: other']);
      expect(lines.join('\n')).not.toContain('(from the existing proxy connection');
    }, PTY_TEST_MS);

    // @case TC-013
    it('the list offers the active profile, preselected, and the last-connect profile with their projects; Enter uses the active profile', async () => {
      seed({ profiles: ['work', 'prod'], active: 'work', recorded: 'prod' });

      const { session } = await startPty(['proxy', 'connect', '--claude-otlp']);
      await session.waitFor(/Which profile should connect use\?/, WAIT_MS);
      const activeChoice = await session.waitFor(/work — active profile/, WAIT_MS);
      const lastConnectChoice = await session.waitFor(/prod — last connect/, WAIT_MS);

      expect(activeChoice).toMatch(/^[❯>] work — active profile, reports to work-proj$/);
      expect(lastConnectChoice).toBe('prod — last connect, reports to prod-proj');

      session.write('\r');

      expect(await session.waitFor(SSO_STOP, WAIT_MS)).toBe(ssoStop('work'));
      const lines = session.lines();
      // After Enter, inquirer redraws the answered prompt on the row of the last choice (cursor moves, no newline), so
      // that row reads `<last choice> ? Which profile should connect use? <answer>`. Keep only the text before the
      // redrawn question: the list row itself. The answer echo and the question line then hold no list row.
      const listRows = lines.map((line) => line.split(/\s*\? Which profile should connect use\?/)[0].trim());
      const choices = [...new Set(listRows.filter((row) => / — (active profile|last connect|running proxy)/.test(row)))];
      expect(choices).toEqual([activeChoice, lastConnectChoice]);
      expect(lines.findIndex((line) => line.includes('Which profile should connect use?'))).toBeLessThan(
        lines.indexOf(ssoStop('work'))
      );
    }, PTY_TEST_MS);

    // @case TC-013
    it('with no connection record and no saved destination the list keeps its background-sessions question', async () => {
      seed({ profiles: ['work', 'prod'], active: 'work' });

      const { session } = await startPty(['proxy', 'connect', '--claude-otlp']);
      const question = await session.waitFor(/Which profile should/, WAIT_MS);

      expect(question).toContain('Which profile should background sessions be reported with?');
      expect(question).not.toContain('Which profile should connect use?');

      session.write('\r');

      expect(await session.waitFor(SSO_STOP, WAIT_MS)).toBe(ssoStop('work'));
    }, PTY_TEST_MS);

    // @case TC-014
    it.each([
      ['without --verbose', [] as string[], `Using profile: prod ${HINT} To stop this question: codemie profile switch prod`],
      [
        'with --verbose',
        ['--verbose'],
        `Using profile: prod (source: proxy connection) ${HINT} To stop this question: codemie profile switch prod`,
      ],
    ])('choosing the recorded profile %s prints the hint with how to stop the question', async (_label, extra, expected) => {
      seed({ profiles: ['work', 'prod'], active: 'work', recorded: 'prod' });

      const { session } = await startPty(['proxy', 'connect', '--claude-desktop', ...extra]);
      await session.waitFor(/Which profile should connect use\?/, WAIT_MS);
      await session.waitFor(/work — active profile/, WAIT_MS);
      const beforeDown = session.lines().length;
      session.write('\x1b[B');
      await session.waitFor(/^[❯>] prod — last connect/, WAIT_MS, beforeDown);
      session.write('\r');

      expect(await session.waitFor(/^Using profile:/, WAIT_MS)).toBe(expected);
      expect(await session.waitFor(SSO_STOP, WAIT_MS)).toBe(ssoStop('prod'));
    }, PTY_TEST_MS);

    // @case TC-015
    // Installed inquirer re-raises SIGINT instead of rejecting; promptForProfile owns SIGINT while the
    // list is shown, so connect prints the message below and stops (EPMCDME-19181).
    it('Ctrl+C at the list stops connect and changes nothing', async () => {
      seed({ profiles: ['work', 'prod'], active: 'work', recorded: 'prod' });
      const recordBefore = readFileSync(recordPath(), 'utf-8');
      // Every CLI start creates $HOME/.codemie/logs (src/mcp/proxy-logger.ts, at module load), so it says nothing here.
      const skipLogs = (rel: string): boolean => rel === '.codemie' || rel.startsWith('.codemie/');
      const userHomeBefore = snapshotDir(homes.userHome, skipLogs);

      const { session, exited } = await startPty(['proxy', 'connect', '--claude-otlp']);
      await session.waitFor(/Which profile should connect use\?/, WAIT_MS);
      await session.waitFor(/work — active profile/, WAIT_MS);
      session.write('\x03');

      // A short wait: the message follows Ctrl+C at once or not at all.
      expect(await session.waitFor(/No profile was chosen/, CTRL_C_WAIT_MS)).toContain('No profile was chosen. Nothing was changed.');
      await exited;
      expect(readFileSync(recordPath(), 'utf-8')).toBe(recordBefore);
      expect(existsSync(destinationPath())).toBe(false);
      expect(existsSync(join(homes.codemieHome, 'proxy-daemon.json'))).toBe(false);
      expect(snapshotDir(homes.userHome, skipLogs)).toEqual(userHomeBefore);
    }, PTY_TEST_MS);
  });
});
