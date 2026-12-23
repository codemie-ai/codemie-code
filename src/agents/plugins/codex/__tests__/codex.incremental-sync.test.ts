import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const discoverSessions = vi.fn();
const parseSessionFile = vi.fn();
const processSession = vi.fn();

class FakeCodexSessionAdapter {
  discoverSessions = discoverSessions;
  parseSessionFile = parseSessionFile;
  processSession = processSession;
}

vi.mock('../codex.session.js', () => ({
  CodexSessionAdapter: FakeCodexSessionAdapter,
}));

const mockSync = vi.fn();
const mockRetrieveSSOCredentials = vi.fn();

vi.mock('../../../../providers/plugins/sso/session/SessionSyncer.js', () => ({
  SessionSyncer: class {
    sync = mockSync;
  },
}));

// The SSO resolver reads the per-URL cookie slot, then the JWT slot (always empty here).
vi.mock('../../../../utils/security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/security.js')>()),
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials: mockRetrieveSSOCredentials,
      retrieveJWTCredentials: async () => null,
    }),
  },
}));

/** Wait until predicate returns true, polling every 10ms; fails after timeoutMs. */
async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let testCounter = 0;
let currentSessionId = '';

describe('codex.incremental-sync', () => {
  beforeEach(() => {
    // The credential lookup is profile-first; an inherited profile would replace the URL under test.
    vi.stubEnv('CODEMIE_PROFILE_CONFIG', undefined);
    discoverSessions.mockReset();
    parseSessionFile.mockReset();
    processSession.mockReset();
    mockSync.mockReset();
    mockRetrieveSSOCredentials.mockReset();
    delete process.env.CODEMIE_CODEX_SYNC_ENABLED;
    delete process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS;
    testCounter++;
    currentSessionId = `s-${testCounter}`;
  });

  afterEach(async () => {
    const { stopCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    await stopCodexIncrementalSync(currentSessionId);
    // Drain any in-flight tick that started before stop.
    await new Promise((resolve) => setTimeout(resolve, 60));
    discoverSessions.mockReset();
    parseSessionFile.mockReset();
    processSession.mockReset();
    vi.unstubAllEnvs();
  });

  function commonOptions() {
    return {
      sessionId: currentSessionId,
      startedAt: Date.now(),
      cwd: process.cwd(),
      metadata: { name: 'codex', dataPaths: { home: '.codex' } } as never,
      buildContext: () =>
        ({
          sessionId: currentSessionId,
          apiBaseUrl: '',
          cookies: '',
          clientType: 'codemie-codex',
          version: '0.1.0',
          dryRun: false,
        }) as never,
    };
  }

  it('runs a tick on the configured interval and matches realpath cwd', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());

    await waitFor(() => processSession.mock.calls.length >= 2);
    expect(processSession.mock.calls[0]).toEqual([
      '/tmp/rollout.jsonl',
      currentSessionId,
      expect.any(Object),
    ]);
  });

  it('names the rollout on the session record at the first tick that finds the record', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const home = mkdtempSync(join(tmpdir(), 'codex-link-'));
    const previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    try {
      mkdirSync(join(home, 'sessions'), { recursive: true });
      const recordPath = join(home, 'sessions', `${currentSessionId}.json`);
      process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '30';
      discoverSessions.mockResolvedValue([
        { sessionId: 'codex-uuid', filePath: '/tmp/rollout-linked.jsonl', createdAt: Date.now(), agentName: 'codex' },
      ]);
      parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
      processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });

      const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
      startCodexIncrementalSync(commonOptions());
      // The first tick runs before the session record exists
      await waitFor(() => processSession.mock.calls.length >= 1);
      writeFileSync(recordPath, JSON.stringify({
        sessionId: currentSessionId,
        agentName: 'codex',
        status: 'active',
        correlation: { status: 'pending', retryCount: 0 },
      }));
      // Two more ticks: at least one of them started after the record was written
      const ticksBefore = processSession.mock.calls.length;
      await waitFor(() => processSession.mock.calls.length >= ticksBefore + 2);

      const linked = JSON.parse(readFileSync(recordPath, 'utf-8')) as { correlation: { agentSessionFile?: string } };
      expect(linked.correlation.agentSessionFile).toBe('/tmp/rollout-linked.jsonl');
    } finally {
      const { stopCodexIncrementalSync } = await import('../codex.incremental-sync.js');
      await stopCodexIncrementalSync(currentSessionId);
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('skips rollouts whose projectPath does not realpath-match cwd', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '30';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: '/some/other/dir' } });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());

    await waitFor(() => parseSessionFile.mock.calls.length >= 1);
    // Give the tick a chance to finish; processSession must NOT be called.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(processSession).not.toHaveBeenCalled();
  });

  it('skips rollouts older than startedAt - 10s', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '30';
    const startedAt = Date.now();
    discoverSessions.mockResolvedValue([
      { sessionId: 'old', filePath: '/tmp/old.jsonl', createdAt: startedAt - 60_000, agentName: 'codex' },
    ]);

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({ ...commonOptions(), startedAt });

    await waitFor(() => discoverSessions.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(parseSessionFile).not.toHaveBeenCalled();
    expect(processSession).not.toHaveBeenCalled();
  });

  it('does not start a timer when CODEMIE_CODEX_SYNC_ENABLED=false', async () => {
    process.env.CODEMIE_CODEX_SYNC_ENABLED = 'false';
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '20';

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(discoverSessions).not.toHaveBeenCalled();
  });

  it('is idempotent — second start with same sessionId is a no-op', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '40';
    discoverSessions.mockResolvedValue([]);

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());
    startCodexIncrementalSync(commonOptions());

    await waitFor(() => discoverSessions.mock.calls.length >= 1);
    // Wait a bit longer to confirm no extra ticks pile up from a duplicate timer.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // One timer at 40ms over ~150ms produces ≈3-4 ticks; two timers would produce ≈6-8.
    expect(discoverSessions.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('stopCodexIncrementalSync clears the timer', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '30';
    discoverSessions.mockResolvedValue([]);

    const { startCodexIncrementalSync, stopCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());
    await stopCodexIncrementalSync(currentSessionId);

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(discoverSessions).not.toHaveBeenCalled();
  });

  it('stopCodexIncrementalSync resolves only after an in-flight tick finishes', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '20';
    let release: () => void = () => undefined;
    discoverSessions.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve([]);
    }));

    const { startCodexIncrementalSync, stopCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());
    await waitFor(() => discoverSessions.mock.calls.length >= 1);

    let stopped = false;
    const stopping = stopCodexIncrementalSync(currentSessionId).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('stop still waits for the running tick after later interval firings found it in flight', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '20';
    let release: () => void = () => undefined;
    discoverSessions.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve([]);
    }));

    const { startCodexIncrementalSync, stopCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());
    await waitFor(() => discoverSessions.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 70));

    let stopped = false;
    const stopping = stopCodexIncrementalSync(currentSessionId).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('calls SessionSyncer.sync() on tick when ssoUrl/syncApiUrl set and credentials available', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });
    mockRetrieveSSOCredentials.mockResolvedValue({ cookies: { session: 'abc123' } });
    mockSync.mockResolvedValue({ success: true, message: 'ok' });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({
      ...commonOptions(),
      ssoUrl: 'https://codemie.example.com',
      syncApiUrl: 'https://sync.example.com',
      cliVersion: '1.2.3',
    });

    await waitFor(() => mockSync.mock.calls.length >= 1);
    expect(mockRetrieveSSOCredentials).toHaveBeenCalledWith('https://codemie.example.com');
    expect(mockSync).toHaveBeenCalledWith(
      currentSessionId,
      expect.objectContaining({
        apiBaseUrl: 'https://sync.example.com',
        cookies: 'session=abc123',
        clientType: 'codemie-codex',
        version: '1.2.3',
        dryRun: false,
        sessionId: currentSessionId,
      })
    );
  });

  it('uploads under the client type of the launch', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });
    mockRetrieveSSOCredentials.mockResolvedValue({ cookies: { session: 'abc123' } });
    mockSync.mockResolvedValue({ success: true, message: 'ok' });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({
      ...commonOptions(),
      ssoUrl: 'https://codemie.example.com',
      syncApiUrl: 'https://sync.example.com',
      env: { CODEMIE_CLIENT_TYPE: 'codemie-codex-acp' },
    });

    await waitFor(() => mockSync.mock.calls.length >= 1);
    expect(mockSync.mock.calls[0][1].clientType).toBe('codemie-codex-acp');
  });

  it('hands the sender a supersede check that re-reads the same credentials', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });
    mockRetrieveSSOCredentials.mockResolvedValue({ cookies: { session: 'abc123' } });
    mockSync.mockResolvedValue({ success: true, message: 'ok' });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({
      ...commonOptions(),
      ssoUrl: 'https://codemie.example.com',
      syncApiUrl: 'https://sync.example.com',
    });

    await waitFor(() => mockSync.mock.calls.length >= 1);
    const context = mockSync.mock.calls[0][1];
    expect(typeof context.credentialsSuperseded).toBe('function');

    const readsBefore = mockRetrieveSSOCredentials.mock.calls.length;
    mockRetrieveSSOCredentials.mockResolvedValue({ cookies: { session: 'newer' } });
    await expect(context.credentialsSuperseded('session=abc123')).resolves.toBe(true);
    await expect(context.credentialsSuperseded('session=newer')).resolves.toBe(false);
    expect(mockRetrieveSSOCredentials.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(mockRetrieveSSOCredentials.mock.calls.at(-1)).toEqual(['https://codemie.example.com']);
  });

  it('skips upload when ssoUrl or syncApiUrl is not set', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync(commonOptions());

    await waitFor(() => processSession.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockRetrieveSSOCredentials).not.toHaveBeenCalled();
  });

  it('skips upload when SSO credentials are not available', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });
    mockRetrieveSSOCredentials.mockResolvedValue(null);

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({
      ...commonOptions(),
      ssoUrl: 'https://codemie.example.com',
      syncApiUrl: 'https://sync.example.com',
    });

    await waitFor(() => processSession.mock.calls.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('continues the tick even if the upload throws', async () => {
    process.env.CODEMIE_CODEX_SYNC_INTERVAL_MS = '50';
    discoverSessions.mockResolvedValue([
      { sessionId: 'codex-uuid', filePath: '/tmp/rollout.jsonl', createdAt: Date.now(), agentName: 'codex' },
    ]);
    parseSessionFile.mockResolvedValue({ metadata: { projectPath: process.cwd() } });
    processSession.mockResolvedValue({ success: true, processors: {}, totalRecords: 1, failedProcessors: [] });
    mockRetrieveSSOCredentials.mockResolvedValue({ cookies: { session: 'abc' } });
    mockSync.mockRejectedValue(new Error('network failure'));

    const { startCodexIncrementalSync } = await import('../codex.incremental-sync.js');
    startCodexIncrementalSync({
      ...commonOptions(),
      ssoUrl: 'https://codemie.example.com',
      syncApiUrl: 'https://sync.example.com',
    });

    await waitFor(() => processSession.mock.calls.length >= 2);
  });
});
