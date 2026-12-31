/**
 * The OTLP plugin's own spool walk (CR-029): a session proxy's interceptor delivers the sessions of its destination
 * segment and leaves every other segment alone. Real spool files, real walk and tick; only the network, the daemon
 * state and the credential store are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

const readStateMock = vi.fn();
const fetchMock = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../../core/credential-owner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withVerifiedOwner: vi.fn(async (creds: unknown) => creds),
}));
vi.mock('../otlp-spool/auth-state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  areCredentialsStale: vi.fn(() => false),
  resolveFreshCredentials: vi.fn(async () => undefined),
}));

/** No owner claim: no evidence identity, so no policy fetch; delivery is the legacy wire. */
const credentials = toSSOAuth({ type: 'cookie', record: { cookies: { session: 'test-cookie' }, apiUrl: 'https://own.example.com' } }, 'https://own.example.com');
const DEST = { project: 'Proj Seg', environmentUrl: 'https://seg.example.com', owner: 'a@example.com' };
const OTHER = { project: 'Proj Other', environmentUrl: 'https://other.example.com', owner: 'b@example.com' };

let home = '';
let spool = '';

async function seed(sessionId: string, dest: typeof DEST): Promise<string> {
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
  const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
  const segment = spoolSegment(dest);
  const dir = join(spool, segment);
  await mkdir(dir, { recursive: true });
  const event = { type: 'agent.tool.end', session_id: sessionId, codemie_project_name: 'Proj Hook' };
  await writeFile(join(dir, `${sessionId}.hooks.ndjson`), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) })}\n`);
  await withSpoolSegment(segment, () => writeStatus(sessionId, createStatus()));
  await writeFile(join(spool, `${sessionId}.destination.json`), JSON.stringify(dest));
  return dir;
}

/** A session spooled at the spool root, as the background proxy spools them: no segment, no destination. */
async function seedRoot(sessionId: string): Promise<void> {
  const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
  await mkdir(spool, { recursive: true });
  const event = { type: 'agent.tool.end', session_id: sessionId, codemie_project_name: 'Proj Root' };
  await writeFile(join(spool, `${sessionId}.hooks.ndjson`), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) })}\n`);
  await writeStatus(sessionId, createStatus());
}

/** A JWT login whose token names no email claim (the legacy wire, no policy fetch). */
async function jwtLogin(apiUrl: string): Promise<{ token: string; login: unknown }> {
  const { explicitJwtAuth } = await import('@/providers/plugins/sso/auth/index.js');
  const token = ['{"alg":"none"}', '{"sub":"svc"}'].map((p) => Buffer.from(p).toString('base64url')).join('.') + '.sig';
  return { token, login: explicitJwtAuth(token, apiUrl) };
}

describe('OtlpPlugin — the interceptor walks its own destination segment', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    home = await mkdtemp(join(tmpdir(), 'otlp-plugin-seg-'));
    spool = join(home, 'proxy', 'otlp-spool');
    vi.stubEnv('CODEMIE_HOME', home);
    vi.stubEnv('OTLP_SEND_MAX_ATTEMPTS', '0'); // a hooks-only session is forwarded at once
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    readStateMock.mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://daemon.example.com' });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(home, { recursive: true, force: true });
  });

  it('a stopping session proxy sends its own segment to the recorded environment and never touches another segment', async () => {
    await seed('s-own', DEST);
    const otherDir = await seed('s-other', OTHER);
    const before = await readFile(join(otherDir, 's-other.status'));
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: { get: () => credentials },
      config: { analyticsKey: 'test-launch-key', analyticsDestination: DEST },
    } as never);

    await interceptor.onProxyStop?.();

    const posts = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      project: (init as { headers: Record<string, string> }).headers['X-CodeMie-Project'],
    }));
    expect(posts).toEqual([{ url: 'https://seg.example.com/v1/analytics/cli-analytics/event-hooks', project: 'Proj Seg' }]);
    expect(await readFile(join(otherDir, 's-other.status'))).toEqual(before);
    expect(readStateMock).not.toHaveBeenCalled();
  });

  it('a JWT session proxy forwards its segment with the launch token, never a stored sync login', async () => {
    await seed('s-own', DEST);
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const { explicitJwtAuth } = await import('@/providers/plugins/sso/auth/index.js');
    // No email claim keeps the legacy wire (no policy fetch); what matters here is which credential is sent.
    const token = ['{"alg":"none"}', '{"sub":"svc"}'].map((p) => Buffer.from(p).toString('base64url')).join('.') + '.sig';
    const launchToken = explicitJwtAuth(token, 'https://seg.example.com');
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: { get: () => launchToken },
      syncCredentialRefresher: { get: () => credentials },
      config: { authMethod: 'jwt', analyticsKey: 'test-launch-key', analyticsDestination: DEST },
    } as never);

    await interceptor.onProxyStop?.();

    const headers = fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers);
    expect(headers).toHaveLength(1);
    expect(headers[0]['authorization']).toBe(`Bearer ${token}`);
    expect(headers[0]['cookie']).toBeUndefined();
  });

  it('a JWT session proxy leaves the spool root alone: another account\'s queued session is not sent with the launch token', async () => {
    await seed('s-own', DEST);
    await seedRoot('s-root');
    const before = await readFile(join(spool, 's-root.status'));
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const { login } = await jwtLogin('https://seg.example.com');
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: { get: () => login },
      config: { authMethod: 'jwt', analyticsKey: 'test-launch-key', analyticsDestination: DEST },
    } as never);

    await interceptor.onProxyStop?.();

    const projects = fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers['X-CodeMie-Project']);
    expect(projects).toEqual(['Proj Seg']);
    expect(await readFile(join(spool, 's-root.status'))).toEqual(before);
  });

  it('an SSO session proxy still delivers the spool root, as before', async () => {
    await seedRoot('s-root');
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: { get: () => credentials },
      config: { analyticsKey: 'test-launch-key', analyticsDestination: DEST },
    } as never);

    await interceptor.onProxyStop?.();

    const projects = fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers['X-CodeMie-Project']);
    expect(projects).toEqual(['Proj Root']);
  });

  it('S1 CR-053: a sweep before the first successful tick keeps the undelivered sessions of the proxy\'s own segment', async () => {
    const dir = await seed('s-own', DEST);
    const at = new Date(Date.now() - 91 * 86_400_000); // idle past the evidence idle limit, never delivered
    for (const name of await readdir(dir)) await utimes(join(dir, name), at, at);
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    // No login yet: no tick has computed the segment.
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: undefined,
      config: { analyticsKey: 'test-launch-key', analyticsDestination: DEST },
    } as never);

    await (interceptor as unknown as { runSweep: () => Promise<void> }).runSweep();

    expect((await readdir(dir)).sort()).toEqual(['s-own.hooks.ndjson', 's-own.status']);
  });

  it('after switching from login to ingest, the ingest daemon walks only its ingest segment and never sends an unsent root login backlog', async () => {
    const { writeIngestDestination } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { ingestSpoolSegment } = await import('@/agents/core/analytics-destination/spool-segment.js');
    const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
    const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    const { OtlpPlugin } = await import('../otlp.plugin.js');

    const ingestRecord = {
      ingestUrl: 'https://ingest.example.com/cli-analytics',
      receiverAssignsOwner: false,
      ingestHeaders: { Authorization: 'Bearer ingest-token' },
    };
    await writeIngestDestination(ingestRecord);
    const segment = ingestSpoolSegment(ingestRecord);

    // An open session collected unsent login events at the spool root before switching to ingest.
    await seedRoot('s-open');
    const rootStatusBefore = await readFile(join(spool, 's-open.status'));
    // After switching to ingest, the same open session posts a new event which claims s-open as `ingest` and spools into the ingest segment.
    const segDir = join(spool, segment);
    await mkdir(segDir, { recursive: true });
    const ingestEvent = { type: 'agent.tool.end', session_id: 's-open', event_id: 'evt-after-switch' };
    await writeFile(join(segDir, 's-open.hooks.ndjson'), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(ingestEvent) })}\n`);
    await withSpoolSegment(segment, () => writeStatus('s-open', createStatus()));
    await writeFile(
      join(spool, 's-open.destination.json'),
      JSON.stringify({ project: '', environmentUrl: ingestRecord.ingestUrl, owner: 'receiver', collection: 'ingest' })
    );

    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: undefined,
      config: { ingestIntake: true, analyticsKey: 'ingest-key' },
    } as never);

    await interceptor.onProxyStop?.();

    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'POST');
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toBe('https://ingest.example.com/cli-analytics/event-hooks');
    expect(String((posts[0][1] as RequestInit).body)).toContain('evt-after-switch');
    expect(String((posts[0][1] as RequestInit).body)).not.toContain('Proj Root');
    // The root login backlog was never touched or sent to the ingest URL.
    expect(await readFile(join(spool, 's-open.status'))).toEqual(rootStatusBefore);
  });

  it('after switching from ingest to login, the login daemon sends new root events for an open session while leaving its earlier ingest segment untouched', async () => {
    const { ingestSpoolSegment } = await import('@/agents/core/analytics-destination/spool-segment.js');
    const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
    const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    const { OtlpPlugin } = await import('../otlp.plugin.js');

    const ingestRecord = { ingestUrl: 'https://ingest.example.com/cli-analytics', receiverAssignsOwner: true };
    const segment = ingestSpoolSegment(ingestRecord);
    const segDir = join(spool, segment);
    await mkdir(segDir, { recursive: true });
    await writeFile(
      join(segDir, 's-open.hooks.ndjson'),
      `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: 's-open', event_id: 'evt-ingest-before' }) })}\n`
    );
    await withSpoolSegment(segment, () => writeStatus('s-open', createStatus()));
    const segStatusBefore = await readFile(join(segDir, 's-open.status'));
    await writeFile(
      join(spool, 's-open.destination.json'),
      JSON.stringify({ project: '', environmentUrl: ingestRecord.ingestUrl, owner: 'receiver', collection: 'ingest' })
    );

    // After switching back to login, the login daemon spools new events for the same open session at the spool root.
    await seedRoot('s-open');
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: { get: () => credentials },
      config: { analyticsKey: 'test-launch-key' },
    } as never);

    await interceptor.onProxyStop?.();

    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'POST');
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toBe('https://daemon.example.com/v1/analytics/cli-analytics/event-hooks');
    expect(String((posts[0][1] as RequestInit).body)).toContain('Proj Root');
    expect(String((posts[0][1] as RequestInit).body)).not.toContain('evt-ingest-before');
    // The earlier ingest segment remains byte-for-byte untouched on disk.
    expect(await readFile(join(segDir, 's-open.status'))).toEqual(segStatusBefore);
  });

  it('resuming a session with a prior login binding after switching to ingest spools into the active ingest segment and delivers to the ingest URL', async () => {
    const { writeIngestDestination } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { OtlpPlugin } = await import('../otlp.plugin.js');

    // Prior signed-in session proxy already claimed s-resumed in its login segment and wrote the root destination file.
    const loginSegDir = await seed('s-resumed', DEST);
    const loginStatusBefore = await readFile(join(loginSegDir, 's-resumed.status'));

    // Switch machine to ingest destination.
    const ingestRecord = {
      ingestUrl: 'https://ingest.example.com/cli-analytics',
      receiverAssignsOwner: false,
      ingestHeaders: { Authorization: 'Bearer tok' },
    };
    await writeIngestDestination(ingestRecord);

    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: undefined,
      config: { ingestIntake: true, analyticsKey: 'ingest-key' },
    } as never);
    // Send a real intake request through the ingest interceptor for the resumed session.
    const { PassThrough } = await import('node:stream');
    const body = Buffer.from(JSON.stringify({
      agentName: 'claude-code-otlp',
      hookEvents: [{ type: 'agent.tool.end', session_id: 's-resumed', event_id: 'evt-resumed-ingest' }],
    }));
    const res = Object.assign(new PassThrough(), {
      statusCode: 0,
      setHeader: vi.fn(),
      writeHead(code: number) { this.statusCode = code; return this; },
    });
    const ctx = {
      method: 'POST',
      url: '/v1/analytics/hooks',
      headers: { 'content-type': 'application/json' },
      requestBody: body,
      metadata: { gatewayKeyValidated: true },
    };
    const handled = await interceptor.handleRequest?.(ctx as never, {} as never, res as never, {} as never);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(202);

    await interceptor.onProxyStop?.();

    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'POST');
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toBe('https://ingest.example.com/cli-analytics/event-hooks');
    expect(String((posts[0][1] as RequestInit).body)).toContain('evt-resumed-ingest');
    // The earlier login segment was not touched or overwritten.
    expect(await readFile(join(loginSegDir, 's-resumed.status'))).toEqual(loginStatusBefore);
  });

  it('resuming a session after switching from ingest A to ingest B spools into ingest B segment and delivers to ingest B', async () => {
    const { writeIngestDestination } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { OtlpPlugin } = await import('../otlp.plugin.js');
    const { PassThrough } = await import('node:stream');

    const ingestA = {
      ingestUrl: 'https://ingest-a.example.com/cli-analytics',
      receiverAssignsOwner: false,
      ingestHeaders: { Authorization: 'Bearer tok-a' },
    };
    await writeIngestDestination(ingestA);

    const makeRes = () => Object.assign(new PassThrough(), {
      statusCode: 0,
      setHeader: vi.fn(),
      writeHead(code: number) { this.statusCode = code; return this; },
    });

    const interceptorA = new OtlpPlugin().createInterceptor({
      credentialRefresher: undefined,
      config: { ingestIntake: true, analyticsKey: 'ingest-key-a' },
    } as never);
    const resA = makeRes();
    await interceptorA.handleRequest?.(
      {
        method: 'POST',
        url: '/v1/analytics/hooks',
        headers: { 'content-type': 'application/json' },
        requestBody: Buffer.from(JSON.stringify({
          agentName: 'claude-code-otlp',
          hookEvents: [{ type: 'agent.tool.end', session_id: 's-switch', event_id: 'evt-ingest-a' }],
        })),
        metadata: { gatewayKeyValidated: true },
      } as never,
      {} as never,
      resA as never,
      {} as never
    );
    expect(resA.statusCode).toBe(202);

    // Switch to ingest B without draining ingest A.
    const ingestB = {
      ingestUrl: 'https://ingest-b.example.com/cli-analytics',
      receiverAssignsOwner: false,
      ingestHeaders: { Authorization: 'Bearer tok-b' },
    };
    await writeIngestDestination(ingestB);

    const interceptorB = new OtlpPlugin().createInterceptor({
      credentialRefresher: undefined,
      config: { ingestIntake: true, analyticsKey: 'ingest-key-b' },
    } as never);
    const resB = makeRes();
    await interceptorB.handleRequest?.(
      {
        method: 'POST',
        url: '/v1/analytics/hooks',
        headers: { 'content-type': 'application/json' },
        requestBody: Buffer.from(JSON.stringify({
          agentName: 'claude-code-otlp',
          hookEvents: [{ type: 'agent.tool.end', session_id: 's-switch', event_id: 'evt-ingest-b' }],
        })),
        metadata: { gatewayKeyValidated: true },
      } as never,
      {} as never,
      resB as never,
      {} as never
    );
    expect(resB.statusCode).toBe(202);

    await interceptorB.onProxyStop?.();

    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'POST');
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toBe('https://ingest-b.example.com/cli-analytics/event-hooks');
    expect(String((posts[0][1] as RequestInit).body)).toContain('evt-ingest-b');
    expect(String((posts[0][1] as RequestInit).body)).not.toContain('evt-ingest-a');
  });
});
