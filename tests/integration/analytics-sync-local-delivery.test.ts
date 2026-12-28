/**
 * The daily delivery of the local folder through the CLI as a process: `codemie analytics sync run` with the sessions
 * of `analytics/sessions/` written directly, so no daemon runs and nothing is waited for. A git target is a local bare
 * repository (`file://`); a webhook target is an HTTPS receiver on loopback with a certificate made for the run. Each
 * case has its own CODEMIE_HOME, user home and global git config.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { gunzipSync } from 'zlib';
import { describeRun, expectExit, realDir, runIsolatedCli, snapshotDir, type IsolatedRunResult } from '../helpers/isolated-cli.js';
import { cleanUpHomes, DAEMON_DIST, freeLoopbackPort } from '../helpers/local-daemon.js';
import { schedulerStandIns } from '../helpers/scheduler-stand-ins.js';
import { localFolderHome, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { hasOpenssl, startHttpsReceiver, type HttpsReceiver } from '../helpers/https-receiver.js';
import { hooksLine, lineIdOf, seedTrackedSession, storeSession, telemetryLogsLine } from '../helpers/stored-sessions.js';

/** Above the 45 s each CLI run may take: a case makes up to four runs in a row. */
const CASE_TIMEOUT_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION = '11111111-2222-4333-8444-000000000019';

type OtlpLine = Record<string, Array<{ resource?: { attributes?: Array<{ key: string; value: { stringValue?: string } }> } }>>;

/** The resources of one OTLP export request line. */
function resourcesOf(line: string): Array<Array<{ key: string; value: { stringValue?: string } }>> {
  const parsed = JSON.parse(line) as OtlpLine;
  return Object.values(parsed).flat().map((entry) => entry.resource?.attributes ?? []);
}

/** The values of `key` over every resource of `line`. */
function resourceValues(line: string, key: string): string[] {
  return resourcesOf(line).flatMap((attributes) => attributes.filter((a) => a.key === key).map((a) => a.value.stringValue ?? ''));
}

const gunzipLines = (bytes: Buffer): string[] => gunzipSync(bytes).toString('utf-8').split('\n').filter(Boolean);

describe('the delivery of the local folder (sync run, no daemon)', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    if (!existsSync(join('dist', 'cli', 'index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-delivery-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  /** A machine of the local folder with no client and no daemon, the sync settings and the local-folder record written. */
  function machine(name: string, settings: Record<string, unknown>, email = 'dev@example.com'): LocalFolderHome {
    const h = localFolderHome(sandbox, name, { clients: [], port: 1, email });
    homes.push(h.codemieHome);
    writeFileSync(join(h.codemieHome, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    writeFileSync(join(h.codemieHome, 'analytics-sync.json'), JSON.stringify({ format: 'json', at: '03:00', includeExternal: 'always', ...settings }));
    return h;
  }

  function cli(h: LocalFolderHome, args: string[], env: Record<string, string> = {}): IsolatedRunResult {
    return runIsolatedCli(h, args, { cwd: h.cwd, env: { ...h.env, GIT_ALLOW_PROTOCOL: 'file', ...env }, timeoutMs: 45_000 });
  }

  /** A bare repository with one commit on `main`. */
  function bareRepo(h: LocalFolderHome): { url: string; bare: string } {
    const bare = join(h.root, 'remote.git');
    const seed = join(h.root, 'seed');
    const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: h.env.GIT_CONFIG_GLOBAL } });
    git(['init', '-q', '--bare', '-b', 'main', bare], h.root);
    git(['clone', '-q', bare, seed], h.root);
    writeFileSync(join(seed, 'README.md'), 'team analytics\n');
    git(['add', '-A'], seed);
    git(['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'seed'], seed);
    git(['push', '-q', 'origin', 'HEAD:main'], seed);
    return { url: pathToFileURL(bare).href, bare };
  }

  /** A fresh clone of `bare`: its folder, and the subjects of its commits, newest first. */
  function cloneOf(h: LocalFolderHome, bare: string): { dir: string; commits: string[] } {
    const dir = join(h.root, `verify-${Date.now()}`);
    execFileSync('git', ['clone', '-q', bare, dir], { stdio: 'pipe' });
    const commits = execFileSync('git', ['log', '--format=%s'], { cwd: dir, encoding: 'utf-8' }).trim().split('\n');
    return { dir, commits };
  }

  const installationId = (h: LocalFolderHome): string => readFileSync(join(h.codemieHome, 'installation-id'), 'utf-8').trim();
  const hash8 = (email: string, id: string): string => createHash('sha256').update(`${email.toLowerCase()}\n${id}`).digest('hex').slice(0, 8);
  const utcDate = (): string => new Date().toISOString().slice(0, 10);

  // @case local-folder_TC_019
  it('git target: one commit under the email\'s slug with the OTLP file and the JSON report, named by slug, hash and UTC date', () => {
    const h = machine('l2-20', {});
    const { url, bare } = bareRepo(h);
    writeFileSync(join(h.codemieHome, 'analytics-sync.json'), JSON.stringify({ git: { repoUrl: url }, format: 'json', at: '03:00', includeExternal: 'always' }));
    storeSession(h.codemieHome, SESSION);
    seedTrackedSession(h.codemieHome);

    const run = cli(h, ['analytics', 'sync', 'run']);

    expectExit(run, 0);
    expect(run.stdout).toMatch(/ ok sent 2 files \d+ target=git\n$/);
    const base = `codemie-analytics-dev-example-com-${hash8('dev@example.com', installationId(h))}-${utcDate()}`;
    const { dir, commits } = cloneOf(h, bare);
    expect(commits).toHaveLength(2);
    expect(readdirSync(join(dir, 'dev-example-com')).sort()).toEqual([`${base}.otlp.jsonl.gz`, `${base}.report.json`]);
    const lines = gunzipLines(readFileSync(join(dir, 'dev-example-com', `${base}.otlp.jsonl.gz`)));
    expect(lines).toHaveLength(1);
    expect(resourceValues(lines[0], 'codemie.line_id')).toEqual([lineIdOf(`${SESSION}.hooks.jsonl`, `${SESSION}-0`)]);
  }, CASE_TIMEOUT_MS);

  describe.skipIf(!hasOpenssl())('webhook target', () => {
    let receiver: HttpsReceiver;

    beforeAll(async () => {
      receiver = await startHttpsReceiver(join(sandbox, 'receiver'));
    });

    afterAll(async () => {
      await receiver?.close();
    });

    type Post = { type: string; attachments: Array<{ contentType: string; name: string; contentBytes: string }> };
    const attachmentsSince = (from: number) => receiver.posts().slice(from).map((post) => (post.body as Post).attachments);

    // @case local-folder_TC_020
    it('one POST per file, the OTLP file before the report; the OTLP file is application/gzip and decodes as gzip', () => {
      const h = machine('l2-21', { webhookUrl: receiver.url });
      storeSession(h.codemieHome, SESSION);
      seedTrackedSession(h.codemieHome);
      const before = receiver.posts().length;

      const run = cli(h, ['analytics', 'sync', 'run'], receiver.env);

      expectExit(run, 0);
      const posts = attachmentsSince(before);
      expect(posts.map((attachments) => attachments.length)).toEqual([1, 1]);
      const [[otlp], [report]] = posts;
      expect(otlp.name).toMatch(/^codemie-analytics-dev-example-com-[0-9a-f]{8}-\d{4}-\d{2}-\d{2}\.otlp\.jsonl\.gz$/);
      expect(otlp.contentType).toBe('application/gzip');
      const bytes = Buffer.from(otlp.contentBytes, 'base64');
      expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
      expect(gunzipLines(bytes)).toHaveLength(1);
      expect(report.name).toBe(otlp.name.replace(/\.otlp\.jsonl\.gz$/, '.report.json'));
      expect(report.contentType).toBe('application/json');
    }, CASE_TIMEOUT_MS);

    // @case local-folder_TC_021
    it('the sync email is the user.email of every resource, replacing one a client sent; the slug is lowercased', () => {
      const EMAIL = 'John.Doe@Example.com';
      const h = machine('l2-23', { webhookUrl: receiver.url }, EMAIL);
      const hooksName = `${SESSION}.hooks.jsonl`;
      const logsName = `${SESSION}.otel_logs.jsonl`;
      storeSession(h.codemieHome, SESSION, { lines: [hooksLine(SESSION, { lineId: lineIdOf(hooksName, 'a') })] });
      storeSession(h.codemieHome, SESSION, {
        stream: 'otel_logs',
        lines: [telemetryLogsLine(SESSION, 'claude.own@other.example', { lineId: lineIdOf(logsName, 'b') })],
      });
      const before = receiver.posts().length;

      const run = cli(h, ['analytics', 'sync', 'run'], receiver.env);

      expectExit(run, 0);
      const [[otlp]] = attachmentsSince(before);
      expect(otlp.name).toMatch(/^codemie-analytics-john-doe-example-com-/);
      const lines = gunzipLines(Buffer.from(otlp.contentBytes, 'base64'));
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        for (const attributes of resourcesOf(line)) {
          expect(attributes.filter((a) => a.key === 'user.email').map((a) => a.value.stringValue)).toEqual([EMAIL]);
        }
      }
    }, CASE_TIMEOUT_MS);

    // @case local-folder_TC_022
    it('two runs over overlapping windows send the same lines with the same ids and leave the stored sessions unchanged', () => {
      const h = machine('l2-25', { webhookUrl: receiver.url });
      const name = `${SESSION}.hooks.jsonl`;
      storeSession(h.codemieHome, SESSION, {
        lines: [0, 1, 2].map((i) => hooksLine(SESSION, { type: `agent.event.${i}`, lineId: lineIdOf(name, String(i)) })),
      });
      const sessions = join(h.codemieHome, 'analytics', 'sessions');
      const stored = () => snapshotDir(sessions).map((entry) => `${entry}:${entry.includes(':') ? createHash('sha256').update(readFileSync(join(sessions, entry.split(':')[0]))).digest('hex') : ''}`);
      const storedBefore = stored();
      const sentIds = (from: number): string[] => {
        const otlp = attachmentsSince(from).flat().find((attachment) => attachment.name.endsWith('.otlp.jsonl.gz'))!;
        return gunzipLines(Buffer.from(otlp.contentBytes, 'base64')).flatMap((line) => resourceValues(line, 'codemie.line_id'));
      };

      const first = receiver.posts().length;
      expectExit(cli(h, ['analytics', 'sync', 'run'], receiver.env), 0);
      const second = receiver.posts().length;
      expectExit(cli(h, ['analytics', 'sync', 'run'], receiver.env), 0);

      expect(sentIds(first).slice(0, 3)).toEqual([0, 1, 2].map((i) => lineIdOf(name, String(i))));
      expect(sentIds(second)).toEqual(sentIds(first).slice(0, 3));
      expect(stored()).toEqual(storedBefore);
    }, CASE_TIMEOUT_MS);

    // @case local-folder_TC_023
    it.each([
      [2, false],
      [10, true],
    ] as const)('--lookback-days 7 and the marker %i days old: a session last written 9 days ago is sent: %s', (markerDays, sent) => {
      const h = machine(`l2-24-${markerDays}`, { webhookUrl: receiver.url, lookbackDays: 7 });
      const OLD = '11111111-2222-4333-8444-000000000009';
      const NEW = '11111111-2222-4333-8444-000000000001';
      storeSession(h.codemieHome, OLD, { mtime: new Date(Date.now() - 9 * DAY_MS) });
      storeSession(h.codemieHome, NEW);
      writeFileSync(join(h.codemieHome, 'analytics-last-sent'), new Date(Date.now() - markerDays * DAY_MS).toISOString());
      const before = receiver.posts().length;

      const run = cli(h, ['analytics', 'sync', 'run'], receiver.env);

      expectExit(run, 0);
      const otlp = attachmentsSince(before).flat().find((attachment) => attachment.name.endsWith('.otlp.jsonl.gz'))!;
      const sessionsSent = gunzipLines(Buffer.from(otlp.contentBytes, 'base64')).map((line) => resourceValues(line, 'codemie.line_id')[0].split('.')[0]);
      expect(sessionsSent.includes(NEW)).toBe(true);
      expect(sessionsSent.includes(OLD), describeRun(run)).toBe(sent);
    }, CASE_TIMEOUT_MS);

    // @case local-folder_TC_024
    it('no stored session sends the report alone; nothing at all is a skip with no POST', () => {
      const h = machine('l2-26', { webhookUrl: receiver.url });
      const before = receiver.posts().length;

      const nothing = cli(h, ['analytics', 'sync', 'run'], receiver.env);

      expectExit(nothing, 0);
      expect(nothing.stdout).toMatch(/ skip no sessions in window \S+ target=webhook\n$/);
      expect(receiver.posts()).toHaveLength(before);

      seedTrackedSession(h.codemieHome);
      const reportOnly = cli(h, ['analytics', 'sync', 'run'], receiver.env);

      expectExit(reportOnly, 0);
      expect(reportOnly.stdout).toMatch(/ ok sent \S+\.report\.json \d+ target=webhook\n$/);
      expect(attachmentsSince(before).flat().map((attachment) => attachment.contentType)).toEqual(['application/json']);
    }, CASE_TIMEOUT_MS);

    // @case local-folder_TC_025
    // An installed machine (the stand-in scheduler holds its job, its daemon runs): the doctor's every local row is ok.
    it.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('after a delivery: proxy doctor --json reports the local folder healthy and exits 0; analytics --export json exits 0 with no deprecation notice', async () => {
      const h = localFolderHome(sandbox, 'l3-01', { clients: ['claude-code'], port: await freeLoopbackPort() });
      homes.push(h.codemieHome);
      const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
      const run = (args: string[]) =>
        runIsolatedCli(h, args, { cwd: h.cwd, env: { ...h.env, ...receiver.env }, pathPrefix: scheduler.dir, timeoutMs: 45_000 });
      expectExit(run(['analytics', 'sync', 'install', '--webhook', receiver.url, '--include-external', 'always']), 0);
      storeSession(h.codemieHome, SESSION);
      expectExit(run(['analytics', 'sync', 'run']), 0);

      const doctor = run(['proxy', 'doctor', '--json']);

      expectExit(doctor, 0);
      const { sections } = JSON.parse(doctor.stdout) as { sections: Array<{ id: string; status: string; message: string }> };
      const local = sections.filter((section) => section.id === 'local');
      expect(local.length, doctor.stdout).toBeGreaterThan(0);
      expect(local.filter((section) => section.status === 'error' || section.status === 'warn'), doctor.stdout).toEqual([]);
      expect(local.map((section) => section.message).join('\n')).toMatch(/^Last delivery to webhook: /m);

      const exported = run(['analytics', '--export', 'json']);

      expectExit(exported, 0);
      expect(`${exported.stdout}${exported.stderr}`).not.toMatch(/deprecat/i);
    }, CASE_TIMEOUT_MS);
  });
});
