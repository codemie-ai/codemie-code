/**
 * One machine of the local folder from install to uninstall, through the CLI as a process, every stage feeding the
 * next with what the stage before it really wrote: `sync install` with all three clients over the user's own Claude
 * settings, `sync status`, one session of each client played through its hook entry (Claude Code's telemetry posted to
 * the daemon too), the move into `analytics/sessions/` by the daemon's sweep with short timers, `sync run` to a git
 * repository and a webhook, a second run the same day, then `sync uninstall`. What the spool held is compared with what
 * was moved, and what was moved with what was delivered, line by line.
 *
 * This is also the smoke test of the local folder, and the one place where every client's gathering and the move of
 * every stream are checked: the other files test the edges of each stage alone.
 *
 * The scheduler stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`, so the suite
 * skips there. The webhook target needs `openssl` for its certificate; without it only the git target is used.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli, snapshotDir } from '../helpers/isolated-cli.js';
import { alive, cleanUpHomes, DAEMON_DIST, freeLoopbackPort, stateOf } from '../helpers/local-daemon.js';
import { claudeSettingsPath, localFolderHome, type LocalClientName } from '../helpers/local-folder-home.js';
import { claudeExport, playSession, postOtlp, type Signal } from '../helpers/client-events.js';
import { hasOpenssl, startHttpsReceiver, type HttpsReceiver } from '../helpers/https-receiver.js';
import { loadedName, schedulerStandIns } from '../helpers/scheduler-stand-ins.js';
import { lineIdOf } from '../helpers/stored-sessions.js';
import { gunzipLines, lineIds, movedLineIds, teamRepo, waitForMoves } from '../helpers/team-repo.js';

const TASK = 'com.example.codemie-journey';
const SESSIONS: Record<LocalClientName, string> = {
  'claude-code': '88888888-2222-4333-8444-000000000001',
  'copilot-cli': '88888888-2222-4333-8444-000000000002',
  'copilot-chat': '88888888-2222-4333-8444-000000000003',
};
const SIGNALS: Signal[] = ['logs', 'metrics', 'traces'];
/**
 * A sweep every ~1.2 s, as the other journeys, but an ended session moved after 9 s and an open one after 15 s: each
 * session's spool is read before its move, also when a hook process is slow to start or to exit.
 */
const SPOOL_READ_TIMERS = {
  OTLP_SWEEP_INTERVAL_MINUTES: '0.005',
  OTLP_ENDED_SESSION_GRACE_MINUTES: '0.15',
  OTLP_ABANDONED_SESSION_GRACE_MINUTES: '0.25',
};
const WAIT = { timeout: 5_000, interval: 50 };

type Attribute = { key: string; value: { stringValue?: string } };
type HookLine = {
  resourceLogs: Array<{
    resource: { attributes: Attribute[] };
    scopeLogs: Array<{ scope: { name: string }; logRecords: Array<{ attributes: Attribute[] }> }>;
  }>;
};
type WebhookPost = { attachments: Array<{ contentType: string; name: string; contentBytes: string }> };

const sorted = (values: string[]): string[] => [...values].sort();
const linesOf = (path: string): string[] => readFileSync(path, 'utf-8').split('\n').filter(Boolean);

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the local folder from install to uninstall', () => {
  let sandbox: string;
  let receiver: HttpsReceiver | undefined;
  const homes: string[] = [];

  beforeAll(async () => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-journey-')));
    if (hasOpenssl()) receiver = await startHttpsReceiver(join(sandbox, 'receiver'));
  });

  afterAll(async () => {
    await receiver?.close();
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  // @case local-folder_TC_001
  // @case local-folder_TC_010
  // @case local-folder_TC_017
  // @case local-folder_TC_032
  it('three clients\' sessions are gathered, moved line for line, delivered once each, delivered again the same day unchanged, and kept by uninstall', async () => {
    const clients = Object.keys(SESSIONS) as LocalClientName[];
    const h = localFolderHome(sandbox, 'journey', { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    Object.assign(h.env, { GIT_ALLOW_PROTOCOL: 'file', ...SPOOL_READ_TIMERS, ...receiver?.env });
    const cli = (args: string[]) => runIsolatedCli(h, args, { cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 60_000 });
    const team = teamRepo(h);
    const claudeSettings = claudeSettingsPath(h.userHome);
    const settingsBefore = `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`;
    writeFileSync(claudeSettings, settingsBefore);

    // 1. Install: local mode, all three clients set up against the daemon, the job registered.
    const install = cli([
      'analytics', 'sync', 'install', '--git-repo', team.url, ...(receiver ? ['--webhook', receiver.url] : []),
      '--include-external', 'always', '--task-name', TASK,
    ]);
    expectExit(install, 0);
    expect(install.stdout).toMatch(/^ {2}Mode: {13}local — delivers the OTLP files of .*analytics[\\/]sessions beside the JSON report$/m);
    expect(install.stdout).toMatch(/^ {2}Clients set up: {3}Claude Code, Copilot CLI, Copilot Chat$/m);
    const record = JSON.parse(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8')) as Record<string, unknown>;
    expect(record).toMatchObject({ version: 2, kind: 'local-folder' });
    expect(Object.keys(record).sort()).toEqual(['kind', 'savedAt', 'version']);
    const daemon = stateOf(h.codemieHome)!;
    expect(daemon).toMatchObject({ mode: 'local', profile: '', port: h.port });
    expect(daemon).not.toHaveProperty('targetUrl');
    expect(alive(daemon.pid)).toBe(true);
    const claude = JSON.parse(readFileSync(claudeSettings, 'utf-8')) as { theme: string; env: Record<string, string> };
    expect(claude.theme).toBe('dark');
    expect(claude.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`http://127.0.0.1:${h.port}/v1/analytics/otlp`);
    expect(scheduler.loaded()).toEqual([loadedName(TASK)]);

    const status = cli(['analytics', 'sync', 'status']);
    expectExit(status, 0);
    expect(status.stdout).toMatch(/^Mode: local — /m);
    expect(status.stdout).toContain(`OS job name:           ${TASK}`);

    // 2. One session of each client to its end, Claude Code's telemetry posted before its end, as Claude Code posts it.
    // What the spool holds of each is read as soon as the session is played, before the graces have passed.
    const spoolDir = join(h.codemieHome, 'analytics', 'spool');
    const spooled = new Map<string, string[]>();
    // Copilot Chat first: its session sends no end, so it moves on the abandoned grace, which runs while the others play.
    for (const client of ['copilot-chat', 'claude-code', 'copilot-cli'] as const) {
      const sessionId = SESSIONS[client];
      const runs = await playSession(h, client, sessionId, h.cwd, h.env, ['start', 'prompt', 'tool']);
      if (client === 'claude-code') {
        for (const signal of SIGNALS) expect(await postOtlp(daemon.url, signal, claudeExport(signal, sessionId))).toBe(200);
      }
      runs.push(...await playSession(h, client, sessionId, h.cwd, h.env, ['end']));
      for (const run of runs) expect(run.code, `${client}: ${run.stderr}`).toBe(0);
      if (client === 'copilot-cli') {
        // The daemon reads Copilot's shutdown after the sessionEnd hook and adds the run's final summary to the spool.
        await expect.poll(() => readFileSync(join(spoolDir, `${sessionId}.hooks.ndjson`), 'utf-8'), WAIT).toContain('agent.session.summary');
      }
      for (const name of readdirSync(spoolDir).filter((file) => file.startsWith(sessionId) && file.endsWith('.ndjson'))) {
        spooled.set(name.replace(/\.ndjson$/, '.jsonl'), linesOf(join(spoolDir, name)));
      }
    }
    const expectedFiles = [
      ...clients.map((client) => `${SESSIONS[client]}.hooks.jsonl`),
      ...SIGNALS.map((signal) => `${SESSIONS['claude-code']}.otel_${signal}.jsonl`),
    ];
    expect(sorted([...spooled.keys()])).toEqual(sorted(expectedFiles));

    // 3. The sweep moves every session: each line as it was spooled, its line id the hash of that spool line; hook
    // events as LogsData of codemie-cli carrying the developer's git identity.
    await waitForMoves(h, expectedFiles, Object.values(SESSIONS));
    const sessionsDir = join(h.codemieHome, 'analytics', 'sessions');
    for (const [name, lines] of spooled) {
      expect(linesOf(join(sessionsDir, name)).map((line) => lineIds([line])[0]), name).toEqual(lines.map((line) => lineIdOf(name, line)));
    }
    for (const client of clients) {
      const hooks = linesOf(join(sessionsDir, `${SESSIONS[client]}.hooks.jsonl`)).map((line) => JSON.parse(line) as HookLine);
      expect(hooks.length, client).toBeGreaterThanOrEqual(4);
      for (const hook of hooks) {
        const [entry] = hook.resourceLogs;
        expect(entry.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'codemie-cli' } });
        expect(entry.scopeLogs[0].scope.name).toBe('codemie.hooks');
      }
      const developerNames = hooks.flatMap((hook) => hook.resourceLogs[0].scopeLogs[0].logRecords[0].attributes)
        .filter((a) => a.key === 'developer_name').map((a) => a.value.stringValue);
      expect(new Set(developerNames), client).toEqual(new Set(['dev@example.com']));
    }
    const movedIds = movedLineIds(h);
    const sessionsBefore = snapshotDir(sessionsDir);

    // 4. The daily run: every moved line is delivered exactly once, to each target. No session here was launched by
    // CodeMie, so there is no JSON report: the OTLP file goes alone.
    const posted = receiver?.posts().length ?? 0;
    const first = cli(['analytics', 'sync', 'run']);

    expectExit(first, 0);
    const files = team.delivered();
    expect([...files.keys()]).toHaveLength(1);
    const [otlpName] = [...files.keys()];
    expect(otlpName).toMatch(/^codemie-analytics-dev-example-com-[0-9a-f]{8}-\d{4}-\d{2}-\d{2}\.otlp\.jsonl\.gz$/);
    expect(first.stdout, describeRun(first)).toContain(` ok sent ${otlpName} ${files.get(otlpName)!.length} target=git\n`);
    expect(sorted(lineIds(gunzipLines(files.get(otlpName)!)))).toEqual(sorted(movedIds));
    if (receiver) {
      expect(first.stdout).toContain(` ok sent ${otlpName} ${files.get(otlpName)!.length} target=webhook\n`);
      const attachments = receiver.posts().slice(posted).flatMap((post) => (post.body as WebhookPost).attachments);
      expect(attachments.map((a) => [a.name, a.contentType])).toEqual([[otlpName, 'application/gzip']]);
      expect(sorted(lineIds(gunzipLines(Buffer.from(attachments[0].contentBytes, 'base64'))))).toEqual(sorted(movedIds));
    }

    // 5. A second run the same day sends the same lines again under the same name: nothing lost, nothing doubled.
    const second = cli(['analytics', 'sync', 'run']);

    expectExit(second, 0);
    const again = team.delivered();
    expect([...again.keys()]).toEqual([otlpName]);
    expect(sorted(lineIds(gunzipLines(again.get(otlpName)!)))).toEqual(sorted(movedIds));
    expect(snapshotDir(sessionsDir)).toEqual(sessionsBefore);

    // 6. Uninstall: the user's Claude settings byte for byte; no job, daemon, record, sync settings or spool; the
    // delivered sessions kept.
    const uninstall = cli(['analytics', 'sync', 'uninstall']);

    expectExit(uninstall, 0);
    expect(uninstall.stdout).toContain(`The OS job ${TASK} was removed.`);
    expect(scheduler.loaded()).toEqual([]);
    await expect.poll(() => alive(daemon.pid), { timeout: 10_000 }).toBe(false);
    expect(stateOf(h.codemieHome)).toBeUndefined();
    expect(readFileSync(claudeSettings, 'utf-8')).toBe(settingsBefore);
    expect(existsSync(join(h.codemieHome, 'background-destination.json'))).toBe(false);
    expect(existsSync(join(h.codemieHome, 'analytics-sync.json'))).toBe(false);
    expect(existsSync(spoolDir)).toBe(false);
    expect(snapshotDir(sessionsDir)).toEqual(sessionsBefore);
  }, 120_000);
});
