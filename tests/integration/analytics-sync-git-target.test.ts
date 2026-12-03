/**
 * Integration coverage for the git delivery target (`GitTarget`,
 * `src/cli/commands/analytics/sync/targets/git-target.ts`) against real local bare
 * repositories (`file://` URLs) — the plain `git` behaviour (shallow clones, rejected
 * pushes, rebase retries) that a fake `GitRunner` can't prove on its own.
 *
 * Covers AC5 (two-member rebase: member B pushes first, member A's `deliver` rebases onto
 * the new tip and succeeds without touching B's file), git-path nesting under the
 * configured `path`, and resolving the default branch when `branch` is left unset.
 *
 * The last tests run the real `codemie analytics sync run` of a machine in the local mode over a seeded analytics
 * folder and read what the git target delivered back from a clone (needs `dist/` built).
 *
 * `GIT_ALLOW_PROTOCOL=file` is set here (test setup only, never in production code) in
 * case the local git install restricts the `file://` transport by default.
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createGitRunner, type GitRunner } from '@/cli/commands/analytics/sync/targets/git-client.js';
import { GitTarget } from '@/cli/commands/analytics/sync/targets/git-target.js';
import type { GitSettings, SyncReport } from '@/cli/commands/analytics/sync/types.js';
import { describeRun, expectExit, realDir, runIsolatedCli, snapshotDir } from '../helpers/isolated-cli.js';
import { assertLocalModeBuild, localModeSettings, writeSyncSettings } from '../helpers/local-analytics.js';

process.env.GIT_ALLOW_PROTOCOL = 'file';

const DEVELOPER_EMAIL = 'Dev.User@Example.COM';
const DEVELOPER_SLUG = 'dev-user-example-com';
const DAY_MS = 24 * 60 * 60 * 1000;
const OTLP_FILE = /\.otlp\.jsonl\.gz$/;
const REPORT_FILE = /\.report\.json$/;

interface SeededLine {
  text: string;
  lineId: string;
}

/** One OTLP JSON export request line as the analytics folder holds it, its resource carrying `codemie.line_id`. */
function exportLine(signal: 'logs' | 'metrics', file: string, n: number, extraResource: unknown[] = []): SeededLine {
  const lineId = `${file}:${createHash('sha256').update(`${file}#${n}`).digest('hex').slice(0, 32)}`;
  const resource = {
    attributes: [
      { key: 'service.name', value: { stringValue: 'seeded-client' } },
      { key: 'codemie.line_id', value: { stringValue: lineId } },
      ...extraResource,
    ],
  };
  const body =
    signal === 'logs'
      ? { resourceLogs: [{ resource, scopeLogs: [{ scope: { name: 'seed' }, logRecords: [{ eventName: `seed.${file}.${n}` }] }] }] }
      : { resourceMetrics: [{ resource, scopeMetrics: [{ scope: { name: 'seed' }, metrics: [{ name: `seed.${file}.${n}` }] }] }] };
  return { text: JSON.stringify(body), lineId };
}

/** The resources of one parsed export line, whichever signal it is. */
function resourcesOf(line: string): Array<{ attributes: Array<{ key: string; value: { stringValue?: string } }> }> {
  const parsed = JSON.parse(line) as Record<string, Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> } }>>;
  const key = ['resourceLogs', 'resourceMetrics', 'resourceSpans'].find((k) => Array.isArray(parsed[k]));
  expect(key, `no export key in ${line.slice(0, 80)}`).toBeDefined();
  return parsed[key as string].map((entry) => entry.resource);
}

function attributeOf(resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }, key: string): string[] {
  return resource.attributes.filter((a) => a.key === key).map((a) => a.value.stringValue as string);
}

/** Every file of `dir` with the hash of its bytes and its write time: any change to the folder shows up. */
function folderFingerprint(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return `${name}:${createHash('sha256').update(readFileSync(path)).digest('hex')}:${statSync(path).mtimeMs}`;
    });
}

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function report(owner: string): SyncReport {
  return {
    fileName: `codemie-analytics-${owner}-example-com-2026-11-03.report.json`,
    bytes: Buffer.from(JSON.stringify({ owner }), 'utf-8'),
  };
}

/** The git subcommand of `args`, skipping any leading `-c <key=value>` pairs. */
function subcommand(args: string[]): string | undefined {
  let i = 0;
  while (args[i] === '-c') i += 2;
  return args[i];
}

/** Wraps a real `GitRunner` so that the first call to `git push` runs `onFirstPush` (and
 * awaits it) before letting the real push proceed — used to deterministically land another
 * member's push in between this target's fetch/reset and its own push attempt. */
function raceOnFirstPush(run: GitRunner, onFirstPush: () => Promise<void>): GitRunner {
  let triggered = false;
  return async (args, opts) => {
    if (!triggered && subcommand(args) === 'push') {
      triggered = true;
      await onFirstPush();
    }
    return run(args, opts);
  };
}

describe('GitTarget integration (local bare repos)', () => {
  let root: string;
  let bareDir: string;
  let repoUrl: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'analytics-sync-git-target-'));
    bareDir = join(root, 'bare.git');
    git(['init', '--bare', '-b', 'main', bareDir], root);

    // Seed an initial commit so the bare repo has a real default branch to clone.
    const seedDir = join(root, 'seed');
    git(['clone', bareDir, seedDir], root);
    writeSeedFile(seedDir);
    git(['add', '-A'], seedDir);
    git(['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '-m', 'seed'], seedDir);
    git(['push', 'origin', 'HEAD:main'], seedDir);

    repoUrl = `file://${bareDir}`;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeSeedFile(seedDir: string): void {
    writeFileSync(join(seedDir, 'README.md'), 'seed');
  }

  function cloneForVerification(): string {
    const verifyDir = join(root, 'verify');
    git(['clone', '--depth', '1', bareDir, verifyDir], root);
    return verifyDir;
  }

  it('AC5: when member B pushes first, member A rebases and succeeds without touching B\'s file; A lands on the default branch', async () => {
    const run = createGitRunner();

    const bDir = join(root, 'b-work');
    const settings: GitSettings = { repoUrl };
    const targetB = new GitTarget(settings, 'bob@example.com', run, bDir);
    const reportB = report('bob');

    const aDir = join(root, 'a-work');
    const raceRun = raceOnFirstPush(run, () => targetB.deliver([reportB]));
    let aPushCalls = 0;
    let aRebaseCalls = 0;
    const countingRun: GitRunner = async (args, opts) => {
      if (subcommand(args) === 'push') aPushCalls += 1;
      if (subcommand(args) === 'rebase') aRebaseCalls += 1;
      return raceRun(args, opts);
    };
    const targetA = new GitTarget(settings, 'alice@example.com', countingRun, aDir);
    const reportA = report('alice');

    await targetA.deliver([reportA]);

    // Proves the rebase-retry path actually ran (B's push really did land in between A's
    // fetch/reset and A's own push), not just that the end state happens to look right.
    expect(aPushCalls).toBe(2);
    expect(aRebaseCalls).toBe(1);

    const verifyDir = cloneForVerification();

    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: verifyDir })
      .toString()
      .trim();
    expect(branch).toBe('main');

    const aliceContent = readFileSync(
      join(verifyDir, 'alice-example-com', reportA.fileName),
      'utf-8'
    );
    expect(JSON.parse(aliceContent)).toEqual({ owner: 'alice' });

    const bobContent = readFileSync(join(verifyDir, 'bob-example-com', reportB.fileName), 'utf-8');
    expect(JSON.parse(bobContent)).toEqual({ owner: 'bob' });
  }, 30_000);

  it('nests the slug folder under the configured git path on the resolved default branch', async () => {
    const run = createGitRunner();
    const settings: GitSettings = { repoUrl, path: 'team/reports' };
    const workDir = join(root, 'carol-work');
    const target = new GitTarget(settings, 'carol@example.com', run, workDir);
    const carolReport = report('carol');

    await target.deliver([carolReport]);

    const verifyDir = cloneForVerification();
    const content = readFileSync(
      join(verifyDir, 'team', 'reports', 'carol-example-com', carolReport.fileName),
      'utf-8'
    );
    expect(JSON.parse(content)).toEqual({ owner: 'carol' });
  }, 30_000);
  it('rebases onto several intervening pushes from other members after a shallow fetch (CR-013)', async () => {
    const run = createGitRunner();
    const settings: GitSettings = { repoUrl };

    const others = ['bob', 'dave', 'erin'].map((owner) => ({
      target: new GitTarget(settings, `${owner}@example.com`, run, join(root, `${owner}-work`)),
      report: report(owner),
      owner,
    }));

    const raceRun = raceOnFirstPush(run, async () => {
      for (const other of others) {
        await other.target.deliver([other.report]);
      }
    });
    const targetA = new GitTarget(settings, 'alice@example.com', raceRun, join(root, 'a-work'));
    const reportA = report('alice');

    await targetA.deliver([reportA]);

    const verifyDir = cloneForVerification();
    expect(JSON.parse(readFileSync(join(verifyDir, 'alice-example-com', reportA.fileName), 'utf-8'))).toEqual({
      owner: 'alice',
    });
    for (const other of others) {
      const content = readFileSync(join(verifyDir, `${other.owner}-example-com`, other.report.fileName), 'utf-8');
      expect(JSON.parse(content)).toEqual({ owner: other.owner });
    }
    expect(readFileSync(join(verifyDir, 'README.md'), 'utf-8')).toBe('seed');
  }, 60_000);

  it('a second delivery to a reused working copy without a branch still lands on the remote default', async () => {
    const run = createGitRunner();
    const workDir = join(root, 'frank-work');
    const settings: GitSettings = { repoUrl };

    await new GitTarget(settings, 'frank@example.com', run, workDir).deliver([report('frank')]);
    const second: SyncReport = { fileName: 'second.report.json', bytes: Buffer.from('{"n":2}', 'utf-8') };
    await new GitTarget(settings, 'frank@example.com', run, workDir).deliver([second]);

    const verifyDir = cloneForVerification();
    expect(readFileSync(join(verifyDir, 'frank-example-com', 'second.report.json'), 'utf-8')).toBe('{"n":2}');
  }, 30_000);

  it('pushes a file the target repository ignores alongside the report', async () => {
    const seedDir = join(root, 'seed');
    writeFileSync(join(seedDir, '.gitignore'), '*.gz\n');
    git(['add', '-A'], seedDir);
    git(['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '-m', 'ignore gz'], seedDir);
    git(['push', 'origin', 'HEAD:main'], seedDir);

    const reportFile = report('gina');
    const otlpFile: SyncReport = { fileName: 'gina.otlp.jsonl.gz', bytes: Buffer.from('otlp', 'utf-8') };
    await new GitTarget({ repoUrl }, 'gina@example.com', createGitRunner(), join(root, 'gina-work')).deliver([
      otlpFile,
      reportFile,
    ]);

    const verifyDir = cloneForVerification();
    const tracked = execFileSync('git', ['ls-files', '--', 'gina-example-com'], { cwd: verifyDir })
      .toString()
      .trim()
      .split('\n')
      .sort();
    expect(tracked).toEqual([
      'gina-example-com/codemie-analytics-gina-example-com-2026-11-03.report.json',
      'gina-example-com/gina.otlp.jsonl.gz',
    ]);
  }, 30_000);
  describe('the real `sync run` of a machine in the local mode', () => {
    let homes: { codemieHome: string; userHome: string };
    let folder: string;
    let inWindowLineIds: string[];
    let outOfWindowLineIds: string[];

    /** One session of the analytics folder: a hooks, a logs and a metrics file, all written `ageMs` ago. */
    function seedSession(sessionId: string, ageMs: number, extraResource: unknown[] = []): string[] {
      const lines = {
        hooks: [exportLine('logs', `${sessionId}.hooks.jsonl`, 0, extraResource), exportLine('logs', `${sessionId}.hooks.jsonl`, 1)],
        otel_logs: [exportLine('logs', `${sessionId}.otel_logs.jsonl`, 0)],
        otel_metrics: [exportLine('metrics', `${sessionId}.otel_metrics.jsonl`, 0)],
      };
      const at = new Date(Date.now() - ageMs);
      for (const [stream, seeded] of Object.entries(lines)) {
        const path = join(folder, `${sessionId}.${stream}.jsonl`);
        writeFileSync(path, seeded.map((line) => line.text + '\n').join(''));
        utimesSync(path, at, at);
      }
      return [...lines.hooks, ...lines.otel_logs, ...lines.otel_metrics].map((line) => line.lineId);
    }

    /** A CodeMie session record with a metrics delta, so the JSON report of the run has one session to report. */
    function seedReportSession(sessionId: string): void {
      const sessions = join(homes.codemieHome, 'sessions');
      mkdirSync(sessions, { recursive: true });
      const startTime = Date.now() - DAY_MS;
      writeFileSync(
        join(sessions, `${sessionId}.json`),
        JSON.stringify({
          sessionId,
          agentName: 'claude',
          provider: 'native',
          workingDirectory: '/work/seeded-project',
          startTime,
          endTime: startTime + 60_000,
          status: 'completed',
        })
      );
      writeFileSync(
        join(sessions, `${sessionId}_metrics.jsonl`),
        JSON.stringify({
          recordId: `${sessionId}-0`,
          sessionId,
          agentSessionId: sessionId,
          timestamp: startTime + 1000,
          gitBranch: 'main',
          tools: { Read: 1 },
          toolStatus: { Read: { success: 1, failure: 0 } },
          fileOperations: [{ type: 'edit', path: 'a.ts', linesAdded: 3, linesRemoved: 1 }],
          models: ['claude-sonnet-4-6'],
          syncStatus: 'synced',
          syncAttempts: 0,
        }) + '\n'
      );
    }

    function syncRun() {
      return runIsolatedCli(homes, ['analytics', 'sync', 'run'], { cwd: realDir(join(root, 'work')), timeoutMs: 60_000 });
    }

    /** A fresh clone of the delivered repository: its slug folder's files by name. */
    function deliveredFiles(cloneName: string): Map<string, Buffer> {
      const dir = join(root, cloneName);
      git(['clone', '--depth', '1', bareDir, dir], root);
      const slugDir = join(dir, DEVELOPER_SLUG);
      return new Map(readdirSync(slugDir).map((name) => [name, readFileSync(join(slugDir, name))]));
    }

    beforeEach(() => {
      assertLocalModeBuild();
      homes = { codemieHome: realDir(join(root, 'codemie-home')), userHome: realDir(join(root, 'user-home')) };
      folder = join(homes.codemieHome, 'analytics', 'sessions');
      mkdirSync(folder, { recursive: true });
      // The sync email is the CLI config's, with the capital letters a developer typed.
      writeFileSync(
        join(homes.codemieHome, 'codemie-cli.config.json'),
        JSON.stringify({ version: 2, activeProfile: 'default', profiles: {}, userEmail: DEVELOPER_EMAIL })
      );
      writeSyncSettings(homes.codemieHome, localModeSettings({
        webhookUrl: undefined,
        git: { repoUrl },
        includeExternal: 'always',
      }));
      // `a-` sorts before `b-`, and a resource-level `user.email` of another person is replaced, not kept.
      inWindowLineIds = seedSession('a-in-window', DAY_MS, [{ key: 'user.email', value: { stringValue: 'someone.else@example.test' } }]);
      outOfWindowLineIds = seedSession('b-out-of-window', 20 * DAY_MS);
      seedReportSession('report-in-window');
    });

    // @case local-analytics-mode_TC_006
    it('delivers the in-window sessions as one gzip OTLP file with the developer\'s email on every resource, beside the JSON report, in one commit, and leaves the folder as it was', () => {
      const folderBefore = folderFingerprint(folder);
      const treeBefore = snapshotDir(folder);
      const commitsBefore = Number(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: bareDir }).toString().trim());

      const first = syncRun();

      expectExit(first, 0);
      expect(first.stdout, describeRun(first)).toContain('ok sent 2 files');
      expect(first.stdout).toContain('target=git');
      const commitsAfter = Number(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: bareDir }).toString().trim());
      expect(commitsAfter, 'the two files land in one commit').toBe(commitsBefore + 1);
      const committed = execFileSync('git', ['show', '--name-only', '--format=', 'main'], { cwd: bareDir })
        .toString()
        .trim()
        .split('\n')
        .sort();
      expect(committed).toHaveLength(2);
      expect(committed.every((path) => path.startsWith(`${DEVELOPER_SLUG}/`))).toBe(true);

      const files = deliveredFiles('verify-first');
      const names = [...files.keys()];
      const otlpNames = names.filter((name) => OTLP_FILE.test(name));
      const reportNames = names.filter((name) => REPORT_FILE.test(name));
      expect(otlpNames).toHaveLength(1);
      expect(reportNames).toHaveLength(1);
      expect(otlpNames[0]).toMatch(new RegExp(`^codemie-analytics-${DEVELOPER_SLUG}-\\d{4}-\\d{2}-\\d{2}\\.otlp\\.jsonl\\.gz$`));
      expect(reportNames[0]).toMatch(new RegExp(`^codemie-analytics-${DEVELOPER_SLUG}-\\d{4}-\\d{2}-\\d{2}\\.report\\.json$`));

      // A gzip stream: the gzip magic, not zip ("PK") or tar ("ustar" at 257).
      const gz = files.get(otlpNames[0]) as Buffer;
      expect([gz[0], gz[1]]).toEqual([0x1f, 0x8b]);
      expect(gz.subarray(0, 2).toString('latin1')).not.toBe('PK');
      const lines = gunzipSync(gz).toString('utf-8').split('\n').filter((line) => line !== '');

      const deliveredIds = lines.flatMap((line) => resourcesOf(line).flatMap((resource) => attributeOf(resource, 'codemie.line_id')));
      expect(deliveredIds, 'only the in-window session, every line with its own id, in file order').toEqual(inWindowLineIds);
      expect(deliveredIds.some((id) => outOfWindowLineIds.includes(id))).toBe(false);
      expect(new Set(deliveredIds).size, 'lines of different bytes never share an id').toBe(deliveredIds.length);
      for (const line of lines) {
        for (const resource of resourcesOf(line)) {
          // Exactly one `user.email`, in the case the developer typed: the one a line came with is replaced.
          expect(attributeOf(resource, 'user.email')).toEqual([DEVELOPER_EMAIL]);
        }
      }

      const report = JSON.parse((files.get(reportNames[0]) as Buffer).toString('utf-8')) as {
        meta: { userEmail: string };
        sessions: Array<{ sessionId: string }>;
      };
      expect(report.meta.userEmail).toBe(DEVELOPER_EMAIL);
      expect(report.sessions.map((session) => session.sessionId)).toEqual(['report-in-window']);

      expect(folderFingerprint(folder), 'session files byte for byte and mtime unchanged').toEqual(folderBefore);
      expect(snapshotDir(folder)).toEqual(treeBefore);

      // A second run over the same window delivers the same lines under the same ids.
      const second = syncRun();

      expectExit(second, 0);
      const secondFiles = deliveredFiles('verify-second');
      const secondOtlp = [...secondFiles.keys()].filter((name) => OTLP_FILE.test(name));
      expect(secondOtlp).toEqual(otlpNames);
      const secondLines = gunzipSync(secondFiles.get(secondOtlp[0]) as Buffer).toString('utf-8').split('\n').filter((line) => line !== '');
      expect(secondLines).toEqual(lines);
      expect(folderFingerprint(folder)).toEqual(folderBefore);
      expect(existsSync(join(folder, 'a-in-window.moving'))).toBe(false);
    }, 120_000);
  });
});
