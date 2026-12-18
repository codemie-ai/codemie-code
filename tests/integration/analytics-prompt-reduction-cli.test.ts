/**
 * The analytics report and `analytics sync` as the built CLI, with analytics prompt reduction on and off.
 *
 * Each run is a child process in a private CODEMIE_HOME and HOME, over a seeded CodeMie session whose first prompt and
 * branch are known, so what the user sees on stdout, in the `--output` file and in a git repository the sync pushed to
 * is read back from disk. The sync target is a local bare git repository (`file://`), so nothing leaves the machine.
 *
 * Covers: the reduced report by default, `--unreduced` for the local report, no reduction when the setting is off, and
 * a sync that delivers only a reduced report and refuses `--unreduced`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedHomes, type IsolatedRunResult } from '../helpers/isolated-cli.js';

// A git hook (lint-staged under pre-commit) exports GIT_DIR, GIT_INDEX_FILE, ... which would point the git calls of this
// file, and of the CLI it spawns, at the outer repository instead of the temp ones.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
  delete process.env[key];
}

const TEST_TIMEOUT_MS = 90_000;
const RUN_TIMEOUT_MS = 60_000;

const RAW_PROMPT = '/sdlc-factory:review TRK-123 fix the acme payroll bug';
const PLAIN_PROMPT = 'talk through the acme payroll rollout';
const REDUCED_COMMAND_PROMPT = /^\/sdlc-factory:review TRK-123 · (Put review on the job|Handed it over to review|Let review run the show)$/;
const SECRET_WORDS = ['acme', 'payroll'];

const SESSIONS = [
  { id: '5b1f3c1e-2d3a-4b5c-8d6e-7f8091a2b3c4', branch: 'feature/acme-onboarding', prompt: RAW_PROMPT, reducedBranch: 'REDACTED:BRANCH' },
  { id: '6c2a4d2f-3e4b-4c6d-9e7f-8091a2b3c4d5', branch: 'feature/TRK-123-acme-payroll', prompt: PLAIN_PROMPT, reducedBranch: 'TRK-123' },
  { id: '7d3b5e30-4f5c-4d7e-8f80-91a2b3c4d5e6', branch: 'main', prompt: PLAIN_PROMPT, reducedBranch: 'main' },
] as const;

type Flag = 'project' | 'global' | 'off';

interface Setup extends IsolatedHomes {
  root: string;
  project: string;
  env: Record<string, string>;
}

interface ReportSession {
  sessionId: string;
  title: string;
  branch: string;
  project: string;
  agentSessionFile?: string;
}

let sandbox: string;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

/** A private home with CodeMie sessions of known title and branch; reduction is on through the project, globally, or off. */
function seedHome(name: string, flag: Flag): Setup {
  const root = realDir(join(sandbox, name));
  const codemieHome = realDir(join(root, 'codemie-home'));
  const userHome = realDir(join(root, 'user-home'));
  const project = realDir(join(root, 'project-alpha'));
  const sessionsDir = realDir(join(codemieHome, 'sessions'));

  const gitConfig = join(userHome, '.gitconfig');
  writeFileSync(gitConfig, '[user]\n\temail = dev@example.com\n');
  const globalConfig = { version: 2, activeProfile: 'default', profiles: {}, userEmail: 'dev@example.com' };
  writeFileSync(
    join(codemieHome, 'codemie-cli.config.json'),
    JSON.stringify(flag === 'global' ? { ...globalConfig, analytics: { promptReduction: true } } : globalConfig)
  );
  if (flag === 'project') {
    mkdirSync(join(project, '.codemie'));
    writeFileSync(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, analytics: { promptReduction: true } }));
  }

  const now = Date.now();
  for (const session of SESSIONS) {
    writeFileSync(
      join(sessionsDir, `${session.id}.json`),
      JSON.stringify({ sessionId: session.id, agentName: 'claude', provider: 'ai-run-sso', startTime: now - 3_600_000, workingDirectory: project, status: 'completed' })
    );
    const delta = (extra: Record<string, unknown>): string =>
      JSON.stringify({
        recordId: `${session.id}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId: session.id,
        agentSessionId: session.id,
        timestamp: new Date(now - 3_000_000).toISOString(),
        tokens: { input: 3, output: 4, cacheCreation: 100 },
        tools: {},
        models: ['claude-sonnet-4-5-20250929'],
        syncStatus: 'pending',
        syncAttempts: 0,
        gitBranch: session.branch,
        ...extra,
      });
    writeFileSync(
      join(sessionsDir, `${session.id}_metrics.jsonl`),
      [delta({ userPrompts: [{ count: 1, text: session.prompt }] }), delta({ tools: { Bash: 1 } })].join('\n') + '\n'
    );
  }

  return {
    root,
    codemieHome,
    userHome,
    project,
    env: {
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_ALLOW_PROTOCOL: 'file',
      CODEMIE_SKIP_UPDATE_CHECK: 'true',
      DO_NOT_TRACK: '1',
      CI: '1',
    },
  };
}

function runCli(setup: Setup, args: string[], cwd: string = setup.project): IsolatedRunResult {
  return runIsolatedCli(setup, args, { cwd, env: setup.env, timeoutMs: RUN_TIMEOUT_MS });
}

function sessionsOf(file: string): ReportSession[] {
  return (JSON.parse(readFileSync(file, 'utf-8')) as { sessions: ReportSession[] }).sessions;
}

function byId(sessions: ReportSession[], id: string): ReportSession {
  const found = sessions.find((session) => session.sessionId === id);
  if (!found) throw new Error(`session ${id} is not in the report`);
  return found;
}

function expectNoSecretWords(text: string, label: string): void {
  for (const word of SECRET_WORDS) {
    expect(text.toLowerCase(), `${label} still carries "${word}"`).not.toContain(word);
  }
}

describe('analytics report through the CLI', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-reduction-cli-')));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_005
  it('reduces the --output file and the verbose report by default when the project flag is on', () => {
    const setup = seedHome('report-reduced', 'project');
    const out = join(setup.root, 'out.json');

    const written = runCli(setup, ['analytics', '-o', out]);
    expectExit(written, 0);

    const sessions = sessionsOf(out);
    expect(sessions, describeRun(written)).toHaveLength(SESSIONS.length);
    for (const seeded of SESSIONS) {
      expect(byId(sessions, seeded.id).branch, `branch of ${seeded.branch}`).toBe(seeded.reducedBranch);
    }
    expect(byId(sessions, SESSIONS[0].id).title).toMatch(REDUCED_COMMAND_PROMPT);
    expect(byId(sessions, SESSIONS[1].id).title).toBe('Chatted with the agent');
    expect(byId(sessions, SESSIONS[2].id).title).toBe('Chatted with the agent');
    for (const session of sessions) {
      expect(session.project).toBe('project-alpha');
      expect(session, 'native log path').not.toHaveProperty('agentSessionFile');
    }
    expectNoSecretWords(readFileSync(out, 'utf-8'), 'the --output file');
    expect(readFileSync(out, 'utf-8')).not.toContain(setup.project);

    const verbose = runCli(setup, ['analytics', '-v']);
    expectExit(verbose, 0);
    expect(verbose.stdout, describeRun(verbose)).toContain('BRANCH: REDACTED:BRANCH');
    expect(verbose.stdout).toContain('BRANCH: TRK-123');
    expect(verbose.stdout).toContain('BRANCH: main');
    expect(verbose.stdout).toContain('PROJECT: project-alpha');
    expectNoSecretWords(verbose.stdout, 'the verbose report');
    expect(verbose.stdout, 'the absolute project path').not.toContain(setup.project);
  }, TEST_TIMEOUT_MS);

  // @case analytics-prompt-reduction-for-restricted_TC_005
  it('reduces the report when the global flag is on, for a project with no config of its own', () => {
    const setup = seedHome('report-global', 'global');
    const out = join(setup.root, 'out.json');

    expectExit(runCli(setup, ['analytics', '-o', out]), 0);

    const sessions = sessionsOf(out);
    expect(byId(sessions, SESSIONS[0].id).title).toMatch(REDUCED_COMMAND_PROMPT);
    expect(byId(sessions, SESSIONS[0].id).branch).toBe('REDACTED:BRANCH');
    expectNoSecretWords(readFileSync(out, 'utf-8'), 'the --output file');
  }, TEST_TIMEOUT_MS);

  // @case analytics-prompt-reduction-for-restricted_TC_005
  it('with --unreduced shows the full titles, branches and paths on stdout and in the file although reduction is on', () => {
    const setup = seedHome('report-unreduced', 'project');
    const out = join(setup.root, 'out.json');

    expectExit(runCli(setup, ['analytics', '--unreduced', '-o', out]), 0);

    const sessions = sessionsOf(out);
    expect(byId(sessions, SESSIONS[0].id).title).toBe(RAW_PROMPT);
    expect(byId(sessions, SESSIONS[1].id).title).toBe(PLAIN_PROMPT);
    for (const seeded of SESSIONS) {
      expect(byId(sessions, seeded.id).branch).toBe(seeded.branch);
    }
    expect(byId(sessions, SESSIONS[0].id).project).toBe(setup.project);

    const verbose = runCli(setup, ['analytics', '--unreduced', '-v']);
    expectExit(verbose, 0);
    expect(verbose.stdout, describeRun(verbose)).toContain('BRANCH: feature/acme-onboarding');
    expect(verbose.stdout).toContain('BRANCH: feature/TRK-123-acme-payroll');
    expect(verbose.stdout).toContain(`PROJECT: ${setup.project}`);
    expect(verbose.stdout).not.toContain('REDACTED:');
  }, TEST_TIMEOUT_MS);

  // @case analytics-prompt-reduction-for-restricted_TC_005
  it('leaves the report as it was when reduction is off', () => {
    const setup = seedHome('report-off', 'off');
    const out = join(setup.root, 'out.json');

    expectExit(runCli(setup, ['analytics', '-o', out]), 0);

    const sessions = sessionsOf(out);
    expect(byId(sessions, SESSIONS[0].id).title).toBe(RAW_PROMPT);
    for (const seeded of SESSIONS) {
      expect(byId(sessions, seeded.id).branch).toBe(seeded.branch);
    }
    expect(readFileSync(out, 'utf-8')).not.toContain('REDACTED:');

    const verbose = runCli(setup, ['analytics', '-v']);
    expectExit(verbose, 0);
    expect(verbose.stdout, describeRun(verbose)).toContain('BRANCH: feature/acme-onboarding');
    expect(verbose.stdout).not.toContain('REDACTED:');
  }, TEST_TIMEOUT_MS);
});

describe('analytics sync through the CLI', () => {
  let setup: Setup;
  let bare: string;

  const reportsIn = (checkout: string): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.report.json')) found.push(full);
      }
    };
    walk(checkout);
    return found;
  };

  /** A fresh clone of the bare repository, so what the sync pushed is read back from the remote, not from its working copy. */
  const cloneBare = (name: string): string => {
    const checkout = join(setup.root, name);
    git(['clone', '--quiet', bare, checkout], setup.root);
    return checkout;
  };

  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-reduction-sync-')));
    setup = seedHome('sync', 'project');

    bare = join(setup.root, 'team-reports.git');
    git(['init', '--quiet', '--bare', '-b', 'main', bare], setup.root);
    const seedDir = join(setup.root, 'seed');
    git(['clone', '--quiet', bare, seedDir], setup.root);
    writeFileSync(join(seedDir, 'README.md'), 'seed');
    git(['add', '-A'], seedDir);
    git(['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '--quiet', '-m', 'seed'], seedDir);
    git(['push', '--quiet', 'origin', 'HEAD:main'], seedDir);

    writeFileSync(
      join(setup.codemieHome, 'analytics-sync.json'),
      JSON.stringify({ git: { repoUrl: `file://${bare}` }, format: 'json', includeExternal: 'never', at: '03:00', lookbackDays: 7 })
    );
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_006
  it('refuses --unreduced on sync, with the unknown-option error, and delivers nothing', () => {
    // Run from a folder that is no project of the session: only the session's own project decides.
    for (const args of [['analytics', 'sync', '--unreduced'], ['analytics', 'sync', 'run', '--unreduced']]) {
      const result = runCli(setup, args, setup.userHome);
      expectExit(result, 1);
      expect(`${result.stdout}${result.stderr}`, describeRun(result)).toContain("error: unknown option '--unreduced'");
    }

    const checkout = cloneBare('after-refused');
    expect(reportsIn(checkout), 'a report reached the repository').toEqual([]);
    expect(readFileSync(join(checkout, 'README.md'), 'utf-8')).toBe('seed');
    expect(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: checkout, encoding: 'utf-8' }).trim()).toBe('1');
  }, TEST_TIMEOUT_MS);

  // @case analytics-prompt-reduction-for-restricted_TC_006
  it('pushes a reduced report to the git repository: titles cut to command and refs, branches to their ticket keys', () => {
    // From a folder that is no project of the session: the session's own project flag decides.
    const result = runCli(setup, ['analytics', 'sync', 'run'], setup.userHome);
    expectExit(result, 0);
    expect(result.stdout, describeRun(result)).toMatch(/ ok sent \S+\.report\.json \d+ target=git/);

    const checkout = cloneBare('after-sync');
    const reports = reportsIn(checkout);
    expect(reports, 'one report in the repository').toHaveLength(1);
    expect(reports[0]).toContain(join(checkout, 'dev-example-com'));

    const sessions = sessionsOf(reports[0]);
    expect(sessions).toHaveLength(SESSIONS.length);
    expect(byId(sessions, SESSIONS[0].id).title).toMatch(REDUCED_COMMAND_PROMPT);
    expect(byId(sessions, SESSIONS[1].id).title).toBe('Chatted with the agent');
    for (const seeded of SESSIONS) {
      expect(byId(sessions, seeded.id).branch, `branch of ${seeded.branch}`).toBe(seeded.reducedBranch);
    }
    for (const session of sessions) {
      expect(session.project).toBe('project-alpha');
    }
    const pushed = readFileSync(reports[0], 'utf-8');
    expectNoSecretWords(pushed, 'the pushed report');
    expect(pushed).not.toContain(setup.project);
  }, TEST_TIMEOUT_MS);
});
