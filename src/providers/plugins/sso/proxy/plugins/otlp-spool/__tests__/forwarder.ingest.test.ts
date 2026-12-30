/**
 * Forwarding as an ingest sender: no login, no identity headers, an authentication failure is a plain delivery failure,
 * and only sessions of the ingest collection are sent. Real spool files, status and tick; only the network, the daemon
 * state and the logger are stand-ins (the cursor write is skipped for the resend cases).
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSSOAuth } from '../../../../auth/selection.js';

const fetchMock = vi.fn();
const h = vi.hoisted(() => ({ skipCursor: new Set<string>(), staleCalls: 0 }));

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../session-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-status.js')>();
  return {
    ...actual,
    advanceCursor: (async (sessionId, stream, ...rest) =>
      h.skipCursor.has(stream) ? undefined : actual.advanceCursor(sessionId, stream, ...rest)) as typeof actual.advanceCursor,
  };
});
vi.mock('../auth-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth-state.js')>();
  return { ...actual, markCredentialsStale: () => { h.staleCalls += 1; actual.markCredentialsStale(); } };
});

const INGEST = 'https://ingest.example.com/cli-analytics';
const RECORD = { ingestUrl: `${INGEST}/`, receiverAssignsOwner: true, savedAt: 1 };
const login = toSSOAuth(
  { type: 'cookie', record: { cookies: { session: 'c' }, apiUrl: 'https://own.example.com', email: 'a@example.com' } } as Parameters<typeof toSSOAuth>[0],
  'https://own.example.com'
);

let base = '';
let home = '';

const hookLine = (sessionId: string, eventId: string): string =>
  `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: sessionId, event_id: eventId }) })}\n`;
const LOGS_BYTES = Buffer.from([0x0a, 0x04, 0x0a, 0x02, 0x08, 0x01]);

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const TRACKING = { ...RECORD, project: 'codeminions', consent: 'yes' as const };

/** A pending OTLP-only session (logs, metrics and traces; no hook ever ran) recorded for the ingest collection. */
async function seedOtelOnly(sessionId: string, segment: string): Promise<void> {
  const dir = join(base, segment);
  await mkdir(dir, { recursive: true });
  for (const suffix of ['logs', 'metrics', 'traces']) await writeFile(join(dir, `${sessionId}.otel_${suffix}.bin`), LOGS_BYTES);
  const { createStatus, writeStatus } = await import('../session-status.js');
  const { withSpoolSegment } = await import('../spool-paths.js');
  await withSpoolSegment(segment, () => writeStatus(sessionId, createStatus()));
  await writeFile(join(base, `${sessionId}.destination.json`), JSON.stringify({ project: '', environmentUrl: INGEST, owner: 'receiver', collection: 'ingest' }));
}

async function statusOf(sessionId: string, segment: string): Promise<import('../session-status.js').SessionStatus | undefined> {
  const { readStatus } = await import('../session-status.js');
  const { withSpoolSegment } = await import('../spool-paths.js');
  return withSpoolSegment(segment, () => readStatus(sessionId));
}

async function senderOf(): Promise<import('../sender.js').Sender> {
  return (await import('../sender.js')).ingestSender(RECORD);
}

/** A pending session with hooks and logs in `segment` (the spool root when undefined), recorded for `collection`. */
async function seed(sessionId: string, segment: string | undefined, collection: 'ingest' | 'login' | undefined, project = ''): Promise<void> {
  const dir = segment ? join(base, segment) : base;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.hooks.ndjson`), hookLine(sessionId, 'evt-1'));
  await writeFile(join(dir, `${sessionId}.otel_logs.bin`), LOGS_BYTES);
  const { createStatus, writeStatus } = await import('../session-status.js');
  const { withSpoolSegment } = await import('../spool-paths.js');
  const write = (): Promise<void> => writeStatus(sessionId, createStatus());
  await (segment ? withSpoolSegment(segment, write) : write());
  if (collection) {
    await writeFile(
      join(base, `${sessionId}.destination.json`),
      JSON.stringify({ project, environmentUrl: INGEST, owner: 'receiver', collection })
    );
  }
}

/** One tick as the daemon runs it for the ingest sender: the walk of its segment only (never root), no credentials. */
async function tickIngest(sender: import('../sender.js').Sender): Promise<void> {
  const { walkSpool } = await import('../spool-walk.js');
  const { processSessionTick } = await import('../tick-processor.js');
  await walkSpool(sender.segment, async (ids) => {
    await Promise.all(ids.map((id) => processSessionTick(id, undefined, { sender })));
  }, { root: false });
}

const posts = (): Array<{ url: string; headers: Record<string, string>; body: unknown }> =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit).method === 'POST')
    .map(([url, init]) => ({ url: String(url), headers: (init as RequestInit).headers as Record<string, string>, body: (init as RequestInit).body }));
const gets = (): string[] =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'GET').map(([url]) => String(url));
const lower = (headers: Record<string, string>): string[] => Object.keys(headers).map((k) => k.toLowerCase());

describe('forwarding as an ingest sender', () => {
  let segment: string;
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    h.skipCursor.clear();
    h.staleCalls = 0;
    base = await mkdtemp(join(tmpdir(), 'otlp-ingest-'));
    home = await mkdtemp(join(tmpdir(), 'otlp-ingest-home-'));
    vi.stubEnv('CODEMIE_HOME', home);
    vi.stubEnv('OTLP_SEND_MAX_ATTEMPTS', '0'); // a session is forwarded at once
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'GET' ? json(200, { organizations: [], version: 'v1' }) : json(200, {}));
    const { useSpoolRoot } = await import('../spool-paths.js');
    useSpoolRoot(base);
    segment = (await senderOf()).segment as string;
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it('ingest send carries no identity headers', async () => {
    await seed('s1', segment, 'ingest');
    await tickIngest(await senderOf());

    const sent = posts();
    expect(sent.map((p) => p.url).sort()).toEqual([`${INGEST}/event-hooks`, `${INGEST}/logs`]);
    for (const { headers } of sent) {
      expect(lower(headers)).not.toContain('authorization');
      expect(lower(headers)).not.toContain('cookie');
      expect(lower(headers)).not.toContain('x-codemie-project');
      expect(headers['X-CodeMie-Session-Id']).toBe('s1');
      expect(headers['X-CodeMie-Client']).toBe('codemie-cli');
      expect(headers['X-CodeMie-CLI']).toMatch(/^codemie-cli\//);
    }
  });

  it('with ingest headers every request carries them: hooks, logs and the policy fetch; without them none does', async () => {
    const { ingestSender } = await import('../sender.js');
    const withHeader = await ingestSender({ ...RECORD, ingestHeaders: { Authorization: 'Bearer placeholder', 'X-Extra': 'e' } });
    await seed('s1', withHeader.segment, 'ingest');
    await tickIngest(withHeader);

    const sent = posts();
    expect(sent.map((p) => p.url).sort()).toEqual([`${INGEST}/event-hooks`, `${INGEST}/logs`]);
    for (const { headers } of sent) {
      expect(headers.Authorization).toBe('Bearer placeholder');
      expect(headers['X-Extra']).toBe('e');
      expect(headers['X-CodeMie-Client']).toBe('codemie-cli');
    }
    const policyCalls = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'GET');
    expect(policyCalls.length).toBeGreaterThan(0);
    for (const [url, init] of policyCalls) {
      expect(String(url)).toBe(`${INGEST}/classification-policy`);
      expect((init as RequestInit & { headers: Record<string, string> }).headers.Authorization).toBe('Bearer placeholder');
    }
  });

  it('an evidence send carries the routed-via and contract headers and still no identity header', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'GET'
        ? json(200, { organizations: [], version: 'v1', publication_contracts: ['1'] })
        : json(200, {}, { 'X-CodeMie-Publication-Contract': '1', 'X-CodeMie-Destination': 'personal' }));
    const sender = await senderOf();
    await seed('s1', segment, 'ingest');
    await writeFile(
      join(base, segment, 's1.hooks.ndjson'),
      `${JSON.stringify({ agentName: 'claude-code-otlp', evidence_v: 1, hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: 's1', event_id: 'evt-1' }) })}\n`
    );
    const { createOrRead, recordKey } = await import('@/agents/core/evidence/record-store.js');
    const id = sender.identity as { api_identity: string; owner_hash: string };
    await createOrRead(recordKey(id.api_identity, id.owner_hash, 's1'), {
      session_id: 's1', launch_mode: 'native', routed_via_codemie: true, routing_proof: 'proven', project_source: 'none',
      api_identity: id.api_identity, owner_hash: id.owner_hash, funding_route: 'api_based', collection_generation: 0,
    });
    await tickIngest(sender);

    const hooks = posts().find((p) => p.url === `${INGEST}/event-hooks`);
    expect(hooks?.headers['X-CodeMie-Publication-Contract']).toBe('1');
    expect(hooks?.headers['X-CodeMie-Routed-Via-CodeMie']).toBeDefined();
    expect(hooks?.headers['X-CodeMie-Client']).toBe('codemie-cli');
    expect(lower(hooks?.headers ?? {})).not.toEqual(expect.arrayContaining(['authorization']));
    expect(lower(hooks?.headers ?? {})).not.toContain('cookie');
    expect(lower(hooks?.headers ?? {})).not.toContain('x-codemie-project');
    expect(lower(hooks?.headers ?? {})).not.toContain('x-codemie-project-source');
    expect(hooks?.headers['X-CodeMie-Session-Id']).toBe('s1');
    expect(hooks?.headers['X-CodeMie-Subscription-Type']).toBeDefined();
  });

  it('a project-bound session sends the Session-Id header but never the Project header', async () => {
    await seed('s1', segment, 'ingest', 'minion-1');
    await tickIngest(await senderOf());

    const sent = posts();
    expect(sent).toHaveLength(2);
    for (const { headers } of sent) {
      expect(lower(headers)).not.toContain('x-codemie-project');
      expect(headers['X-CodeMie-Session-Id']).toBe('s1');
    }
  });

  it('an unbound session of the ingest segment is sent, not discarded as no_project', async () => {
    await seed('s1', segment, 'ingest');
    await tickIngest(await senderOf());

    expect(posts()).toHaveLength(2);
    const { readStatus } = await import('../session-status.js');
    const { withSpoolSegment } = await import('../spool-paths.js');
    const status = await withSpoolSegment(segment, () => readStatus('s1'));
    expect(status?.lastLoss).toBeUndefined();
  });

  it.each([401, 403, 302])('a %i makes one attempt, never marks the login stale and is a delivery failure', async (code) => {
    fetchMock.mockImplementation(async () => new Response('', { status: code }));
    await seed('s1', segment, 'ingest');
    await tickIngest(await senderOf());

    expect(posts()).toHaveLength(1);
    expect(h.staleCalls).toBe(0);
    const { areCredentialsStale } = await import('../auth-state.js');
    expect(areCredentialsStale()).toBe(false);
    const { readStatus } = await import('../session-status.js');
    const { withSpoolSegment } = await import('../spool-paths.js');
    const status = await withSpoolSegment(segment, () => readStatus('s1'));
    expect(status?.cursors.hooks).toBe(0);
    expect(JSON.stringify(status)).toContain(`http_${code}`);
  });

  it('does not acknowledge a 200 HTML response from a misconfigured gateway: queued ingest analytics stay unacknowledged', async () => {
    fetchMock.mockImplementation(async () =>
      new Response('<html>no such route</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await seed('s1', segment, 'ingest');
    await tickIngest(await senderOf());

    const status = await statusOf('s1', segment);
    expect(status?.cursors.hooks).toBe(0);
    expect(status?.cursors.logs).toBe(0);
    expect(status?.delivery?.hooks).toMatchObject({ reason: 'response_unverified' });
    expect(status?.delivery?.logs).toMatchObject({ reason: 'response_unverified' });
  });

  it('reconnecting to a different project, header set, or interior URL path isolates backlog, while rotating a credential value or flush interval keeps draining seamlessly', async () => {
    const { ingestSender } = await import('../sender.js');
    const first = ingestSender({ ...RECORD, project: 'proj-a', ingestHeaders: { Authorization: 'Bearer token-a' } });
    const otherProject = ingestSender({ ...RECORD, project: 'proj-b', ingestHeaders: { Authorization: 'Bearer token-a' } });
    const otherHeaders = ingestSender({ ...RECORD, project: 'proj-a', ingestHeaders: { Authorization: 'Bearer token-a', 'X-Tenant': 't2' } });
    const otherInteriorPath = ingestSender({ ...RECORD, ingestUrl: 'https://ingest.example.com//cli-analytics', project: 'proj-a', ingestHeaders: { Authorization: 'Bearer token-a' } });
    const rotatedCredAndFlush = ingestSender({ ...RECORD, project: 'proj-a', ingestHeaders: { authorization: 'Bearer rotated-token-b' }, flushIntervalSeconds: 15 });

    expect(otherProject.segment).not.toBe(first.segment);
    expect(otherHeaders.segment).not.toBe(first.segment);
    expect(otherInteriorPath.segment).not.toBe(first.segment);
    expect(rotatedCredAndFlush.segment).toBe(first.segment);

    await seed('s-old', first.segment, 'ingest');
    await tickIngest(otherProject);
    await tickIngest(otherHeaders);
    await tickIngest(otherInteriorPath);
    expect(posts()).toEqual([]);

    // Rotating the Authorization token value (and/or changing flush interval) keeps the same segment and drains seamlessly under the new credential.
    await tickIngest(rotatedCredAndFlush);
    expect(posts().map((p) => p.url).sort()).toEqual([`${INGEST}/event-hooks`, `${INGEST}/logs`]);
    for (const { headers } of posts()) {
      expect(headers.authorization).toBe('Bearer rotated-token-b');
    }
  });

  it('makes no GET but the classification policy', async () => {
    await seed('s1', segment, 'ingest');
    await tickIngest(await senderOf());

    expect(gets().filter((url) => url !== `${INGEST}/classification-policy`)).toEqual([]);
  });

  describe('OTEL-only completeness gate parity (AR-7)', () => {
    it.each([
      ['an ingest record with receiverAssignsOwner, project and consent yes', TRACKING],
      ['an ingest record that does not name a project', { ...RECORD, consent: 'yes' as const }],
      ['an ingest record whose work consent is "no"', { ...TRACKING, consent: 'no' as const }],
      ['an ingest record with no consent given', { ...TRACKING, consent: undefined }],
      ['an ingest record whose owner the receiver does not assign', { ...TRACKING, receiverAssignsOwner: false }],
    ])('%s holds an OTLP-only session without hooks as stamp_pending (never forwards without hooks)', async (_name, record) => {
      const { ingestSender } = await import('../sender.js');
      const sender = ingestSender(record);
      const targetSegment = sender.segment as string;
      await seedOtelOnly('s1', targetSegment);
      await tickIngest(sender);

      expect(posts()).toEqual([]);
      expect((await statusOf('s1', targetSegment))?.holds?.session?.reason).toBe('stamp_pending');
      expect((await statusOf('s1', targetSegment))?.cursors).toMatchObject({ logs: 0, metrics: 0, traces: 0 });
    });

    it('a 503 project_analytics_not_enabled response on a session with hooks is still held and retried', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        init.method === 'GET' ? json(200, { organizations: [], version: 'v1' }) : json(503, { detail: 'project_analytics_not_enabled' }));
      const { ingestSender } = await import('../sender.js');
      const sender = ingestSender(TRACKING);
      const targetSegment = sender.segment as string;
      await seed('s1', targetSegment, 'ingest');
      await tickIngest(sender);

      const status = await statusOf('s1', targetSegment);
      expect(status?.cursors.hooks).toBe(0);
      expect(status?.lastLoss).toBeUndefined();
      expect(status?.delivery?.hooks).toMatchObject({ reason: 'destination_hold' });
    });
  });

  describe('a hooks discard because the project is switched off (AR-1)', () => {
    const disabled = (): Response => json(200, { accepted: 0, dropped: 1, reason: 'cli_analytics_disabled' });

    it('is a final discard matching local launch: advances cursor, records endingDiscard, and does not hold', async () => {
      fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
        init.method === 'GET' ? json(200, { organizations: [], version: 'v1' }) : String(url).endsWith('/event-hooks') ? disabled() : json(200, {}));
      await seed('s1', segment, 'ingest');
      await tickIngest(await senderOf());

      const status = await statusOf('s1', segment);
      expect(status?.cursors.hooks).toBeGreaterThan(0);
      expect(status?.endingDiscard?.reason).toBe('cli_analytics_disabled');
      expect(status?.lastDiscard?.reason).toBe('cli_analytics_disabled');
      expect(status?.delivery?.hooks).toBeUndefined();
    });

    it('any other hooks discard of an ingest session still ends it', async () => {
      fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
        init.method === 'GET' ? json(200, { organizations: [], version: 'v1' })
          : String(url).endsWith('/event-hooks') ? json(200, { accepted: 0, dropped: 1, reason: 'session_project_conflict' }) : json(200, {}));
      await seed('s1', segment, 'ingest');
      await tickIngest(await senderOf());

      const status = await statusOf('s1', segment);
      expect(status?.endingDiscard?.reason).toBe('session_project_conflict');
    });
  });

  it('skips a session of the login collection, in the ingest segment and at the root', async () => {
    await seed('seg-login', segment, 'login');
    await seed('seg-bare', segment, undefined);
    await seed('root-bare', undefined, undefined);
    await tickIngest(await senderOf());

    expect(posts()).toEqual([]);
  });

  it('a login sender skips a session of the ingest collection inside a segment', async () => {
    await seed('s1', segment, 'ingest');
    const { loginSender } = await import('../sender.js');
    const { processSessionTick } = await import('../tick-processor.js');
    const { withSpoolSegment } = await import('../spool-paths.js');
    await withSpoolSegment(segment, () => processSessionTick('s1', login, { sender: loginSender(login, segment) }));

    expect(posts()).toEqual([]);
  });

  it('an ingest sender never sends a root-spooled session even if its shared destination record names ingest (login -> ingest switch)', async () => {
    await seed('s-open', undefined, 'ingest');
    const { processSessionTick } = await import('../tick-processor.js');
    await processSessionTick('s-open', undefined, { sender: await senderOf() });

    expect(posts()).toEqual([]);
  });

  it('after switching from ingest to login, the login daemon sends new events spooled at the root even while the session destination record still names ingest', async () => {
    const { readState } = await import('@/cli/commands/proxy/daemon-manager.js');
    vi.mocked(readState).mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://own.example.com' } as never);
    // Earlier ingest activity claimed the session as `ingest` in the shared `.destination.json`.
    await writeFile(
      join(base, 's-open.destination.json'),
      JSON.stringify({ project: '', environmentUrl: INGEST, owner: 'receiver', collection: 'ingest' })
    );
    // After switching back to login, the login daemon spools new events for the same open session at the spool root.
    await writeFile(
      join(base, 's-open.hooks.ndjson'),
      `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.tool.end', session_id: 's-open', event_id: 'evt-login-after-switch', codemie_project_name: 'Proj Login' }) })}\n`
    );
    await writeFile(join(base, 's-open.otel_logs.bin'), LOGS_BYTES);
    const { createStatus, writeStatus } = await import('../session-status.js');
    await writeStatus('s-open', createStatus());

    const { loginSender } = await import('../sender.js');
    const { processSessionTick } = await import('../tick-processor.js');
    // Root tick with a no-email cookie login (legacy wire, sends directly to the login environment).
    const plainLogin = toSSOAuth(
      { type: 'cookie', record: { cookies: { session: 'c' }, apiUrl: 'https://own.example.com' } } as Parameters<typeof toSSOAuth>[0],
      'https://own.example.com'
    );
    await processSessionTick('s-open', plainLogin, { sender: loginSender(plainLogin, undefined) });

    const sent = posts();
    expect(sent.map((p) => p.url).sort()).toEqual([
      'https://own.example.com/v1/analytics/cli-analytics/event-hooks',
      'https://own.example.com/v1/analytics/cli-analytics/logs',
    ]);
    const hooksPost = sent.find((p) => p.url.endsWith('/event-hooks'));
    expect(String(hooksPost?.body)).toContain('evt-login-after-switch');
  });

  it('AC10: an acknowledged logs send whose cursor write is skipped resends the identical bytes', async () => {
    h.skipCursor.add('logs');
    await seed('s1', segment, 'ingest');
    const sender = await senderOf();
    await tickIngest(sender);
    const first = posts().filter((p) => p.url === `${INGEST}/logs`);
    fetchMock.mockClear();
    await tickIngest(sender);
    const again = posts().filter((p) => p.url === `${INGEST}/logs`);

    expect(first).toHaveLength(1);
    expect(again).toHaveLength(1);
    expect(Buffer.from(first[0].body as Buffer).equals(LOGS_BYTES)).toBe(true);
    expect(Buffer.from(again[0].body as Buffer).equals(Buffer.from(first[0].body as Buffer))).toBe(true);
  });

  it('AC10: a resent hooks range is the identical bytes with the same event_ids', async () => {
    h.skipCursor.add('hooks');
    await seed('s1', segment, 'ingest');
    const sender = await senderOf();
    await tickIngest(sender);
    const first = posts().filter((p) => p.url === `${INGEST}/event-hooks`);
    fetchMock.mockClear();
    await tickIngest(sender);
    const again = posts().filter((p) => p.url === `${INGEST}/event-hooks`);

    expect(first).toHaveLength(1);
    expect(again).toHaveLength(1);
    expect(again[0].body).toBe(first[0].body);
    const ids = (body: unknown): string[] =>
      String(body).trim().split('\n').map((line) => (JSON.parse(line) as { event_id: string }).event_id);
    expect(ids(again[0].body)).toEqual(['evt-1']);
    expect(ids(again[0].body)).toEqual(ids(first[0].body));
    expect(await readFile(join(base, segment, 's1.hooks.ndjson'), 'utf-8')).toBe(hookLine('s1', 'evt-1'));
  });

  it('replaces any lowercase content-type header from a pre-existing stored record instead of duplicating Content-Type', async () => {
    const { ingestSender } = await import('../sender.js');
    const legacyWithLowerCt = ingestSender({
      ...RECORD,
      ingestHeaders: { 'content-type': 'text/plain', Authorization: 'Bearer tok' },
    });
    await seed('s-ct', legacyWithLowerCt.segment, 'ingest');
    await tickIngest(legacyWithLowerCt);

    const sent = posts();
    expect(sent.length).toBeGreaterThan(0);
    for (const { headers } of sent) {
      const ctKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'content-type');
      expect(ctKeys).toEqual(['Content-Type']);
      expect(headers['Content-Type']).not.toContain('text/plain');
    }
  });

  it('applyIngestRefusals with consent "no" stops and deletes governed ingest sessions in the ingest segment', async () => {
    const { existsSync } = await import('node:fs');
    const { ingestSender } = await import('../sender.js');
    const { applyIngestRefusals } = await import('../tick-processor.js');
    const { createOrRead, recordKey } = await import('@/agents/core/evidence/record-store.js');
    const { stopReason } = await import('@/agents/core/evidence/stop-marker.js');
    const { writeStatus, createStatus } = await import('../session-status.js');
    const { withSpoolSegment } = await import('../spool-paths.js');

    const record = { ...RECORD, project: 'codeminions', consent: 'no' as const };
    const sender = ingestSender(record);
    const seg = sender.segment as string;
    await seed('s-gov', seg, 'ingest', 'codeminions');
    const status = createStatus();
    status.holds = { session: { reason: 'work_consent_required', since: Date.now() } };
    await withSpoolSegment(seg, () => writeStatus('s-gov', status));
    const id = sender.identity as { api_identity: string; owner_hash: string };
    const key = recordKey(id.api_identity, id.owner_hash, 's-gov');
    await createOrRead(key, {
      session_id: 's-gov',
      launch_mode: 'native',
      routed_via_codemie: false,
      routing_proof: 'proven',
      project: 'codeminions',
      project_source: 'profile',
      api_identity: id.api_identity,
      owner_hash: id.owner_hash,
      funding_route: 'subscription',
      collection_generation: 0,
    });

    const removed = await applyIngestRefusals(record, seg);

    expect(removed).toBe(1);
    expect(await stopReason(key)).toBe('consent_revoked');
    expect(existsSync(join(base, seg, 's-gov.hooks.ndjson'))).toBe(false);
    expect(existsSync(join(base, seg, 's-gov.status'))).toBe(false);
  });

  it('normalizes trailing whitespace in ingestUrl so queue selection and outgoing request path match', async () => {
    const { ingestSender } = await import('../sender.js');
    const clean = ingestSender({ ...RECORD, ingestUrl: `${INGEST}/` });
    const trailingSpace = ingestSender({ ...RECORD, ingestUrl: `${INGEST}/ ` });

    expect(trailingSpace.segment).toBe(clean.segment);
    expect(trailingSpace.routeBase()).toBe(INGEST);

    await seed('s-space', trailingSpace.segment, 'ingest');
    await tickIngest(trailingSpace);

    const urls = posts().map((p) => p.url);
    expect(urls).toContain(`${INGEST}/event-hooks`);
    expect(urls.every((u) => !u.includes('%20'))).toBe(true);
  });

  it('an open subscription-funded ingest session keeps delivering after disconnect->connect and after switching A->B->A', async () => {
    const { rm } = await import('node:fs/promises');
    const { writeIngestDestination, storedDestinationPath } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { resolveConsent } = await import('@/agents/core/evidence/consent-store.js');
    const { createOrRead, recordKey } = await import('@/agents/core/evidence/record-store.js');
    const { stopReason } = await import('@/agents/core/evidence/stop-marker.js');
    const { ingestSender } = await import('../sender.js');

    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'GET'
        ? json(200, { organizations: [], version: 'v1', publication_contracts: ['1'] })
        : json(200, {}, {
            'X-CodeMie-Publication-Contract': '1',
            'X-CodeMie-Destination': 'project',
            'X-CodeMie-Bound-Project': 'codeminions',
          })
    );

    const setupA = { ingestUrl: INGEST, project: 'codeminions', consent: 'yes' as const, receiverAssignsOwner: true };
    await writeIngestDestination(setupA);
    const senderA = ingestSender({ ...setupA, savedAt: 1 });
    const id = senderA.identity as { api_identity: string; owner_hash: string };
    const consentRef = await resolveConsent({ ...id, project: 'codeminions' }, home);
    expect(consentRef).toBeDefined();

    const seedOpen = async (sessionId: string): Promise<string> => {
      await seed(sessionId, senderA.segment, 'ingest', 'codeminions');
      const key = recordKey(id.api_identity, id.owner_hash, sessionId);
      await createOrRead(key, {
        session_id: sessionId,
        launch_mode: 'native',
        routed_via_codemie: false,
        routing_proof: 'proven',
        project: 'codeminions',
        project_source: 'profile',
        api_identity: id.api_identity,
        owner_hash: id.owner_hash,
        po: 'p',
        funding_route: 'subscription',
        negotiate_publication: true,
        collection_generation: 0,
        consent_ref: consentRef,
      });
      return key;
    };

    // Case 1: disconnect (delete background-destination.json) then connect A again with session open.
    const key1 = await seedOpen('s-reconnect');
    await rm(storedDestinationPath(), { force: true });
    await writeIngestDestination(setupA);
    await tickIngest(ingestSender({ ...setupA, savedAt: Date.now() + 100 }));
    expect(await stopReason(key1)).toBeUndefined();
    expect(posts().some((p) => p.url === `${INGEST}/event-hooks` && p.headers['X-CodeMie-Session-Id'] === 's-reconnect')).toBe(true);

    // Case 2: switch A -> B -> A with backlog queued for A.
    fetchMock.mockClear();
    const key2 = await seedOpen('s-aba');
    await writeIngestDestination({ ingestUrl: 'https://ingest-b.example.com/cli-analytics', project: 'other', consent: 'yes', receiverAssignsOwner: true });
    await writeIngestDestination(setupA);
    await tickIngest(ingestSender({ ...setupA, savedAt: Date.now() + 200 }));
    expect(await stopReason(key2)).toBeUndefined();
    expect(posts().some((p) => p.url === `${INGEST}/event-hooks` && p.headers['X-CodeMie-Session-Id'] === 's-aba')).toBe(true);
  });
});
