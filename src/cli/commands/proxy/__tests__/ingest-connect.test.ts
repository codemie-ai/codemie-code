/**
 * `proxy connect --claude-otlp --credential-less --ingest-url`: argument validation before anything is written, the
 * record, the settings, the ingest daemon, the mode line and the health exit. The daemon start and `/health` are stubs.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectOptions } from '../connect-orchestrator.js';
import type { IngestConnectArgs } from '../ingest-connect.js';

const INGEST_URL = 'https://ingest.example.com/api';
const STATE = {
  pid: 1, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', mode: 'ingest',
  version: '0.0.0', startedAt: 'x',
};

let home: string;
let startIngestDaemon: ReturnType<typeof vi.fn>;
let stopIngestDaemon: ReturnType<typeof vi.fn>;
let resolveConnectProfile: ReturnType<typeof vi.fn>;
let promptAnalyticsConfirmation: ReturnType<typeof vi.fn>;
let configLoad: ReturnType<typeof vi.fn>;
let logs: string[];
let warns: string[];
let errors: string[];
let fetchMock: ReturnType<typeof vi.fn>;

function targets(over: Partial<ConnectOptions['targets']> = {}): ConnectOptions['targets'] {
  return {
    claudeCodeOtlp: true, copilotChatOtlp: false, copilotCliOtlp: false, claudeDesktop: true,
    vscode: false, vscodeClaudeCode: true, codexDesktop: false, omp: false, ...over,
  };
}

const pair: IngestConnectArgs = { credentialLess: true, ingestUrl: INGEST_URL, receiverAssignsOwner: true };

async function connect(over: Partial<ConnectOptions> = {}, ingest: Partial<IngestConnectArgs> = {}) {
  const { connectTargets } = await import('../connect-orchestrator.js');
  return connectTargets({ targets: targets(), yes: true, aggregates: ['claude-otlp'], ingest: { ...pair, ...ingest }, ...over });
}

async function paths() {
  const { storedDestinationPath } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
  const { getClaudeSettingsPath } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
  return { record: storedDestinationPath(), settings: getClaudeSettingsPath(), connection: join(home, '.codemie', 'proxy-connection.json') };
}

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'ingest-connect-'));
  vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  logs = [];
  warns = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
  process.exitCode = undefined;
  startIngestDaemon = vi.fn(async () => STATE);
  stopIngestDaemon = vi.fn(async () => true);
  vi.doMock('../ingest-daemon.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../ingest-daemon.js')>()),
    startIngestDaemon,
    stopIngestDaemon,
  }));
  resolveConnectProfile = vi.fn();
  vi.doMock('../connect-destination.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../connect-destination.js')>()),
    resolveConnectProfile,
  }));
  promptAnalyticsConfirmation = vi.fn();
  vi.doMock('../prompts/analytics-confirmation.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../prompts/analytics-confirmation.js')>()),
    promptAnalyticsConfirmation,
  }));
  configLoad = vi.fn();
  vi.doMock('@/utils/config.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/config.js')>();
    return { ...actual, ConfigLoader: { ...actual.ConfigLoader, load: configLoad } };
  });
  fetchMock = vi.fn(async () => new Response('{"status":"ok"}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock('../ingest-daemon.js');
  vi.doUnmock('../connect-destination.js');
  vi.doUnmock('../prompts/analytics-confirmation.js');
  vi.doUnmock('@/utils/config.js');
  process.exitCode = undefined;
  await (await import('@/utils/logger.js')).logger.close();
  rmSync(home, { recursive: true, force: true });
});

describe('proxy connect --credential-less: rejects before writing', () => {
  const rejected: Array<[string, Partial<ConnectOptions>, Partial<IngestConnectArgs>]> = [
    ['--credential-less without --ingest-url', {}, { ingestUrl: undefined }],
    ['--ingest-url without --credential-less', {}, { credentialLess: false }],
    ['--receiver-assigns-owner without the pair', {}, { credentialLess: false, ingestUrl: undefined, receiverAssignsOwner: true }],
    ['--project without the pair', {}, { credentialLess: false, ingestUrl: undefined, project: 'p' }],
    ['--consent without the pair', {}, { credentialLess: false, ingestUrl: undefined, consent: 'yes' }],
    ['--project with only --credential-less', {}, { ingestUrl: undefined, project: 'p' }],
    ['no --yes', { yes: false }, {}],
    ['--profile', { profile: 'work' }, {}],
    ['another target (--vscode)', { targets: targets({ vscode: true }) }, {}],
    ['another target (--copilot-otlp)', { targets: targets({ copilotChatOtlp: true, copilotCliOtlp: true }) }, {}],
    ['an explicit --claude-desktop', { explicitRoutes: { claudeDesktop: true } }, {}],
    ['no Claude Code target', { targets: targets({ claudeCodeOtlp: false }) }, {}],
    ['a URL with userinfo', {}, { ingestUrl: 'https://user:pw@ingest.example.com/api' }],
    ['a URL with a query', {}, { ingestUrl: 'https://ingest.example.com/api?x=1' }],
    ['a URL ending in a bare ?', {}, { ingestUrl: 'https://ingest.example.com/api?' }],
    ['a URL ending in a bare #', {}, { ingestUrl: 'https://ingest.example.com/api#' }],
    ['a non-http(s) URL', {}, { ingestUrl: 'ftp://ingest.example.com/api' }],
    ['an unparsable URL', {}, { ingestUrl: 'not a url' }],
    ['a consent other than yes|no', {}, { consent: 'maybe' }],
    ['a blank project', {}, { project: '  ' }],
    ['--project without --receiver-assigns-owner', {}, { project: 'minion-1', receiverAssignsOwner: false }],
    ['--ingest-header without the pair', {}, { credentialLess: false, ingestUrl: undefined, ingestHeaders: ['Authorization: Bearer x'] }],
    ['--ingest-header without --ingest-url', {}, { ingestUrl: undefined, ingestHeaders: ['Authorization: Bearer x'] }],
    ['--ingest-header without --credential-less', {}, { credentialLess: false, ingestHeaders: ['Authorization: Bearer x'] }],
    ['an --ingest-header without a colon', {}, { ingestHeaders: ['Authorization Bearer x'] }],
    ['a forbidden --ingest-header', {}, { ingestHeaders: ['Cookie: a=b'] }],
    ['a content-type --ingest-header', {}, { ingestHeaders: ['content-type: text/plain'] }],
    ['a bad --ingest-header name', {}, { ingestHeaders: ['A B: x'] }],
    ['--flush-interval-seconds without the pair', {}, { credentialLess: false, ingestUrl: undefined, flushIntervalSeconds: '15' }],
    ['--flush-interval-seconds without --ingest-url', {}, { ingestUrl: undefined, flushIntervalSeconds: '15' }],
    ['--flush-interval-seconds without --credential-less', {}, { credentialLess: false, flushIntervalSeconds: '15' }],
    ['--flush-interval-seconds below minimum (4)', {}, { flushIntervalSeconds: '4' }],
    ['--flush-interval-seconds zero', {}, { flushIntervalSeconds: '0' }],
    ['--flush-interval-seconds negative', {}, { flushIntervalSeconds: '-15' }],
    ['--flush-interval-seconds above maximum (3601)', {}, { flushIntervalSeconds: '3601' }],
    ['--flush-interval-seconds non-integer', {}, { flushIntervalSeconds: '15.5' }],
    ['--flush-interval-seconds non-numeric', {}, { flushIntervalSeconds: '15s' }],
    ['--flush-interval-seconds blank', {}, { flushIntervalSeconds: '  ' }],
  ];

  it.each(rejected)('%s: exit 1, no settings.json, no record, no daemon', async (_name, over, ingest) => {
    const outcome = await connect(over, ingest);

    const p = await paths();
    expect(process.exitCode).toBe(1);
    expect(outcome.wired).toBe(false);
    expect(existsSync(p.settings)).toBe(false);
    expect(existsSync(p.record)).toBe(false);
    expect(startIngestDaemon).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
  });
});

describe('proxy connect --credential-less: a valid call', () => {
  it('needs no login, profile or prompt, and exits 0 once /health answers', async () => {
    const outcome = await connect();

    expect(process.exitCode).not.toBe(1);
    expect(outcome.wired).toBe(true);
    expect(resolveConnectProfile).not.toHaveBeenCalled();
    expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
    expect(configLoad).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${STATE.url}/health`);
    expect(errors).toEqual([]);
  });

  it('writes the record before the daemon starts, merges the settings, and drops proxy-connection.json once connected', async () => {
    const p = await paths();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(p.connection, '{"profile":"old"}');
    startIngestDaemon.mockImplementation(async () => {
      expect(existsSync(p.record)).toBe(true);
      expect(existsSync(p.connection)).toBe(true);
      return STATE;
    });

    await connect({ overwrite: true }, { project: 'minion-1', consent: 'yes', receiverAssignsOwner: true });

    const record = JSON.parse(readFileSync(p.record, 'utf-8'));
    expect(record).toMatchObject({ version: 3, kind: 'ingest', ingestUrl: INGEST_URL, project: 'minion-1', consent: 'yes', receiverAssignsOwner: true });
    const env = JSON.parse(readFileSync(p.settings, 'utf-8')).env;
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toContain(STATE.url);
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toContain(STATE.gatewayKey);
    expect(JSON.parse(env.CODEMIE_ANALYTICS_PROJECT_FILTER)).toHaveLength(1);
    expect(startIngestDaemon).toHaveBeenCalledTimes(1);
    expect(existsSync(p.connection)).toBe(false);
  });

  it('writes every codemie hook with a timeout of at most 10s: no sign-in ever waits in a credential-less collection', async () => {
    await connect({ overwrite: true }, { project: 'minion-1', consent: 'yes', receiverAssignsOwner: true });

    const hooks = JSON.parse(readFileSync((await paths()).settings, 'utf-8')).hooks as Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
    const codemie = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks))
      .filter((h) => h.command.includes('hook --agent claude-code-otlp'));
    expect(codemie.length).toBeGreaterThan(0);
    for (const hook of codemie) expect(hook.timeout).toBeLessThanOrEqual(10);
  });

  it('stores the --ingest-header values in the record, prints only their names, and never logs a value', async () => {
    await connect({}, { project: 'minion-1', ingestHeaders: ['Authorization: Bearer s3cr3t-value', 'X-Extra: other-secret'] });

    const record = JSON.parse(readFileSync((await paths()).record, 'utf-8'));
    expect(record.ingestHeaders).toEqual({ Authorization: 'Bearer s3cr3t-value', 'X-Extra': 'other-secret' });
    const line = logs.find((l) => l.includes('Mode:'))!;
    expect(line).toContain('headers: Authorization, X-Extra');
    for (const out of [...logs, ...errors]) {
      expect(out).not.toContain('s3cr3t-value');
      expect(out).not.toContain('other-secret');
    }
  });

  it('a rejected --ingest-header never prints its value', async () => {
    await connect({}, { ingestHeaders: ['Cookie: s3cr3t-value'] });

    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain('s3cr3t-value');
  });

  it('without --ingest-header the record has no ingestHeaders and the mode line names no headers', async () => {
    await connect({}, { project: 'minion-1' });

    expect('ingestHeaders' in JSON.parse(readFileSync((await paths()).record, 'utf-8'))).toBe(false);
    expect(logs.find((l) => l.includes('Mode:'))).not.toContain('headers');
  });

  it('persists --flush-interval-seconds in the record and prints it in the mode line; omits it when unset', async () => {
    await connect({}, { project: 'minion-1', flushIntervalSeconds: '15' });

    const record = JSON.parse(readFileSync((await paths()).record, 'utf-8'));
    expect(record.flushIntervalSeconds).toBe(15);
    expect(logs.find((l) => l.includes('Mode:'))).toContain('flush: 15s');

    logs = [];
    await connect({}, { project: 'minion-1' });
    const recordWithout = JSON.parse(readFileSync((await paths()).record, 'utf-8'));
    expect('flushIntervalSeconds' in recordWithout).toBe(false);
    expect(logs.find((l) => l.includes('Mode:'))).not.toContain('flush:');
    // Changing flush interval from 15 to undefined restarts the ingest daemon so the new interval takes effect.
    expect(startIngestDaemon).toHaveBeenLastCalledWith(undefined, { restart: true });
  });

  it('without --project tracks no folder and says nothing will be sent', async () => {
    await connect();

    const p = await paths();
    const env = JSON.parse(readFileSync(p.settings, 'utf-8')).env;
    expect(JSON.parse(env.CODEMIE_ANALYTICS_PROJECT_FILTER)).toEqual([]);
    expect(JSON.parse(readFileSync(p.record, 'utf-8')).project).toBeUndefined();
    const line = logs.find((l) => l.includes('Mode:'));
    expect(line).toContain(INGEST_URL);
    expect(line).toContain('none: nothing will be sent');
  });

  it('prints the effective mode: ingest URL, project, consent and owner mode', async () => {
    await connect({}, { project: 'minion-1', consent: 'no', receiverAssignsOwner: true });

    const line = logs.find((l) => l.includes('Mode:'))!;
    expect(line).toContain(INGEST_URL);
    expect(line).toContain('minion-1');
    expect(line).toContain('consent: no');
    expect(line).toContain('receiver assigns the owner');
  });

  it('without --receiver-assigns-owner (and no --project) the line says no owner exists and nothing is sent', async () => {
    await connect({}, { receiverAssignsOwner: false });

    const line = logs.find((l) => l.includes('Mode:'))!;
    expect(line).toContain('consent: not recorded');
    expect(line).toContain('no owner: nothing will be sent');
  });

  it('exits 1 with one reason line when /health does not answer', async () => {
    fetchMock.mockImplementation(async () => { throw new TypeError('fetch failed'); });

    const outcome = await connect({}, { project: 'minion-1' });

    expect(process.exitCode).toBe(1);
    expect(outcome.wired).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${STATE.url}/health`);
  });

  it('exits 1 with one reason line when /health answers a non-2xx', async () => {
    fetchMock.mockImplementation(async () => new Response('no', { status: 503 }));

    await connect({}, { project: 'minion-1' });

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it('exits 1 with one reason line when the daemon does not start', async () => {
    startIngestDaemon.mockImplementation(async () => { throw new Error('port busy'); });

    await connect({}, { project: 'minion-1' });

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('port busy');
  });

  it('exits 75 (EXIT_CODE_DAEMON_SLOW_START) when daemon startup times out and kills the slow-starting child pid in rollback', async () => {
    const { spawn } = await import('node:child_process');
    const { DaemonStartTimeoutError } = await import('../daemon-process.js');
    const { EXIT_CODE_DAEMON_SLOW_START } = await import('../ingest-connect.js');
    expect(EXIT_CODE_DAEMON_SLOW_START).toBe(75);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    startIngestDaemon.mockImplementation(async () => { throw new DaemonStartTimeoutError(10_000, child.pid); });

    try {
      const outcome = await connect({}, { project: 'minion-1' });

      expect(outcome.wired).toBe(false);
      expect(process.exitCode).toBe(75);
      expect(stopIngestDaemon).toHaveBeenCalledTimes(1);
      expect(errors).toHaveLength(1);
      await exited;
      expect(child.killed || child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('exits 75 (EXIT_CODE_DAEMON_SLOW_START) when /health times out', async () => {
    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    fetchMock.mockImplementation(async () => { throw timeoutErr; });

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(75);
    expect(stopIngestDaemon).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });

  it('warns without rejecting when a non-loopback http:// ingest URL is configured with auth headers, and never prints header values', async () => {
    const httpUrl = 'http://10.0.0.5:8080/analytics';
    const outcome = await connect({}, {
      ingestUrl: httpUrl,
      project: 'minion-1',
      ingestHeaders: ['Authorization: Bearer placeholder-secret', 'X-API-Key: k-secret'],
    });

    expect(outcome.wired).toBe(true);
    expect(process.exitCode).not.toBe(1);
    expect(errors).toEqual([]);
    expect(warns.some((w) => w.includes(httpUrl) && w.includes('Authorization') && w.includes('X-API-Key'))).toBe(true);
    for (const out of [...logs, ...warns, ...errors]) {
      expect(out).not.toContain('placeholder-secret');
      expect(out).not.toContain('k-secret');
    }
  });

  it.each([
    ['loopback IPv4', 'http://127.0.0.1:8080/analytics', ['Authorization: Bearer x']],
    ['localhost', 'http://localhost:8080/analytics', ['Authorization: Bearer x']],
    ['loopback IPv6', 'http://[::1]:8080/analytics', ['Authorization: Bearer x']],
    ['https non-loopback', 'https://ingest.example.com/analytics', ['Authorization: Bearer x']],
    ['non-loopback http with non-auth header only', 'http://10.0.0.5:8080/analytics', ['X-Tenant: team-a']],
  ])('does not emit an unencrypted HTTP auth warning for %s', async (_label, ingestUrl, ingestHeaders) => {
    const outcome = await connect({}, { ingestUrl, project: 'minion-1', ingestHeaders });

    expect(outcome.wired).toBe(true);
    expect(warns).toEqual([]);
  });

  it('a later plain connect replaces the ingest record', async () => {
    await connect({}, { project: 'minion-1' });
    const { readBackgroundChoice, writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    expect((await readBackgroundChoice()).kind).toBe('ingest');

    await writeStoredDestination({ project: 'p', environmentUrl: 'https://codemie.example.com/api', owner: 'o', loginUrl: 'https://codemie.example.com' });

    expect((await readBackgroundChoice()).kind).toBe('project');
  });
});

describe('proxy connect --credential-less: a failed connect leaves the machine as it was', () => {
  const PREVIOUS = '{"version":1,"project":"p","environmentUrl":"https://codemie.example.com/api","owner":"o","loginUrl":"https://codemie.example.com","savedAt":1}';
  const PRIOR_SETTINGS = JSON.stringify({
    env: { CUSTOM_FLAG: 'keep' },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp', timeout: 180 }] }],
    },
  });

  async function seedLogin(withSettings = false): Promise<Awaited<ReturnType<typeof paths>>> {
    const p = await paths();
    const { mkdirSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(p.record, PREVIOUS);
    writeFileSync(p.connection, '{"profile":"old"}');
    if (withSettings) {
      mkdirSync(dirname(p.settings), { recursive: true });
      writeFileSync(p.settings, PRIOR_SETTINGS);
    }
    return p;
  }

  it('refuses replacing an existing login project record without --overwrite before writing anything', async () => {
    const p = await seedLogin(true);

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('--overwrite');
    expect(startIngestDaemon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(p.record, 'utf-8')).toBe(PREVIOUS);
    expect(readFileSync(p.connection, 'utf-8')).toBe('{"profile":"old"}');
    expect(readFileSync(p.settings, 'utf-8')).toBe(PRIOR_SETTINGS);
  });

  it('refuses replacing a saved proxy-connection.json without --overwrite even when no background destination record exists', async () => {
    const p = await paths();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(p.connection, JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-30T00:00:00Z' }));

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('--overwrite');
    expect(startIngestDaemon).not.toHaveBeenCalled();
    expect(existsSync(p.record)).toBe(false);
    expect(existsSync(p.connection)).toBe(true);
  });

  it('refuses replacing a live profile daemon without --overwrite even when no destination or connection record exists', async () => {
    const p = await paths();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(
      join(home, '.codemie', 'proxy-daemon.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: 'work',
        gatewayKey: 'gk',
        provider: 'ai-run-sso',
        targetUrl: 'https://codemie.example.com/api',
        version: '0.17.0',
        startedAt: 'x',
      })
    );

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('--overwrite');
    expect(startIngestDaemon).not.toHaveBeenCalled();
    expect(existsSync(p.record)).toBe(false);
  });

  it('the daemon does not start (with --overwrite): restores the previous login record and connection record after reaching startIngestDaemon', async () => {
    const p = await seedLogin(true);
    startIngestDaemon.mockImplementation(async () => { throw new Error('port busy'); });

    const outcome = await connect({ overwrite: true }, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(startIngestDaemon).toHaveBeenCalledTimes(1);
    expect(readFileSync(p.record, 'utf-8')).toBe(PREVIOUS);
    expect(readFileSync(p.connection, 'utf-8')).toBe('{"profile":"old"}');
    expect(readFileSync(p.settings, 'utf-8')).toBe(PRIOR_SETTINGS);
    expect(stopIngestDaemon).toHaveBeenCalledTimes(1);
  });

  it('/health does not answer (with --overwrite): restores the previous login record, connection record and Claude settings after reaching fetch', async () => {
    const p = await seedLogin(true);
    fetchMock.mockImplementation(async () => { throw new TypeError('fetch failed'); });

    const outcome = await connect({ overwrite: true }, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(startIngestDaemon).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(p.record, 'utf-8')).toBe(PREVIOUS);
    expect(readFileSync(p.connection, 'utf-8')).toBe('{"profile":"old"}');
    expect(readFileSync(p.settings, 'utf-8')).toBe(PRIOR_SETTINGS);
    expect(stopIngestDaemon).toHaveBeenCalledTimes(1);
  });

  it('a first connect that fails at /health leaves neither record nor settings.json behind', async () => {
    const p = await paths();
    fetchMock.mockImplementation(async () => new Response('no', { status: 503 }));

    await connect({}, { project: 'minion-1' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(p.record)).toBe(false);
    expect(existsSync(p.settings)).toBe(false);
  });

  it('does not stop an already-running ingest daemon that was adopted by a failed connect', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(home, '.codemie'), { recursive: true });
    const adoptedState = { ...STATE, pid: process.pid };
    writeFileSync(join(home, '.codemie', 'proxy-daemon.json'), JSON.stringify(adoptedState));
    startIngestDaemon.mockResolvedValue(adoptedState);
    fetchMock.mockImplementation(async () => new Response('no', { status: 503 }));

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stopIngestDaemon).not.toHaveBeenCalled();
  });

  it('restarts a previously live login daemon if a failed connect stopped it', async () => {
    await seedLogin(true);
    const previousLoginState = {
      pid: 999_999,
      port: 4001,
      url: 'http://127.0.0.1:4001',
      profile: 'work',
      gatewayKey: 'gk',
      provider: 'ai-run-sso',
      targetUrl: 'https://codemie.example.com/api',
      version: '0.17.0',
      startedAt: 'x',
    };
    const isDaemonAlive = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const startFromState = vi.fn(async () => previousLoginState);
    vi.doMock('../daemon-manager.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../daemon-manager.js')>()),
      readState: vi.fn(async () => previousLoginState),
      isDaemonAlive,
    }));
    vi.doMock('../otlp-cold-start.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../otlp-cold-start.js')>()),
      isRestartableState: vi.fn(() => true),
      startFromState,
    }));
    fetchMock.mockImplementation(async () => new Response('no', { status: 503 }));

    try {
      const outcome = await connect({ overwrite: true }, { project: 'minion-1' });

      expect(outcome.wired).toBe(false);
      expect(stopIngestDaemon).toHaveBeenCalledTimes(1);
      expect(startFromState).toHaveBeenCalledWith(previousLoginState, 4001);
    } finally {
      vi.doUnmock('../daemon-manager.js');
      vi.doUnmock('../otlp-cold-start.js');
    }
  });

  it('warns with the pending session count when reconnecting with different ingest settings strands an earlier segment', async () => {
    const { writeIngestDestination } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { ingestSpoolSegment } = await import('@/agents/core/analytics-destination/spool-segment.js');
    const { mkdirSync } = await import('node:fs');
    const prior = { ingestUrl: INGEST_URL, project: 'proj-a', receiverAssignsOwner: true };
    await writeIngestDestination(prior);
    const priorSegment = ingestSpoolSegment(prior);
    const segDir = join(home, '.codemie', 'proxy', 'otlp-spool', priorSegment);
    mkdirSync(segDir, { recursive: true });
    writeFileSync(join(segDir, 'sess-stranded.hooks.ndjson'), '{"hookEvent":"{}"}\n');

    const outcome = await connect({}, { project: 'proj-b', receiverAssignsOwner: true });

    expect(outcome.wired).toBe(true);
    expect(warns.some((w) => w.includes('1 pending ingest session(s)') && w.includes(priorSegment))).toBe(true);
  });
});

describe('proxy connect --credential-less: over the local folder', () => {
  it('settles the local folder: its spool is removed once the ingest record replaces it when no pending sessions remain', async () => {
    const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { localSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js');
    const { mkdirSync } = await import('node:fs');
    await writeLocalFolderDestination();
    mkdirSync(localSpoolRoot(), { recursive: true });
    writeFileSync(join(localSpoolRoot(), 'left-behind'), 'x');

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(true);
    expect(existsSync(localSpoolRoot())).toBe(false);
    expect(warns).toEqual([]);
  });

  it('preserves the local spool and warns when pending (undrained) local analytics remain', async () => {
    const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { localSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js');
    const { mkdirSync } = await import('node:fs');
    await writeLocalFolderDestination();
    mkdirSync(localSpoolRoot(), { recursive: true });
    const pendingHooks = join(localSpoolRoot(), 'sess-pending.hooks.ndjson');
    writeFileSync(pendingHooks, '{"hookEvent":"{}"}\n');

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(true);
    expect(existsSync(localSpoolRoot())).toBe(true);
    expect(existsSync(pendingHooks)).toBe(true);
    expect(warns.some((w) => w.includes('pending local analytics') && w.includes(localSpoolRoot()))).toBe(true);
  });

  it('removes the local spool when existing local sessions are completely drained', async () => {
    const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { localSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js');
    const { withLocalSpool } = await import('@/cli/commands/shared/analytics-collection/local-spool.js');
    const { createStatus, writeStatus } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
    const { mkdirSync } = await import('node:fs');
    await writeLocalFolderDestination();
    mkdirSync(localSpoolRoot(), { recursive: true });
    const line = '{"hookEvent":"{}"}\n';
    writeFileSync(join(localSpoolRoot(), 'sess-drained.hooks.ndjson'), line);
    const status = createStatus();
    status.cursors.hooks = Buffer.byteLength(line);
    await withLocalSpool(() => writeStatus('sess-drained', status));

    const outcome = await connect({}, { project: 'minion-1' });

    expect(outcome.wired).toBe(true);
    expect(existsSync(localSpoolRoot())).toBe(false);
    expect(warns).toEqual([]);
  });

  it('a failed connect keeps the local folder record and its spool', async () => {
    const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { localSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js');
    const { mkdirSync } = await import('node:fs');
    await writeLocalFolderDestination();
    mkdirSync(localSpoolRoot(), { recursive: true });
    fetchMock.mockImplementation(async () => new Response('no', { status: 503 }));

    await connect({}, { project: 'minion-1' });

    const { readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    expect((await readBackgroundChoice()).kind).toBe('local-folder');
    expect(existsSync(localSpoolRoot())).toBe(true);
  });
});
