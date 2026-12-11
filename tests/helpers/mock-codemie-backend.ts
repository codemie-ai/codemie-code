/**
 * A local stand-in for the CodeMie API that a real CLI and proxy daemon can sign in to and deliver analytics to.
 * It records every request (path, cookie, `X-CodeMie-Project`, body) for the test to assert on.
 */

import { createServer, type IncomingMessage } from 'node:http';

export const EVENT_HOOKS_PATH = '/v1/analytics/cli-analytics/event-hooks';

export interface RecordedRequest {
  method: string;
  path: string;
  cookie?: string;
  project?: string;
  body: string;
}

export interface MockBackend {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** What `GET /v1/user` answers: the signed-in account and the projects it may report to. */
export interface CodeMieUser {
  userId: string;
  name: string;
  username: string;
  email: string;
  applications: string[];
  applications_admin: string[];
}

export type HookEvent = Record<string, unknown>;

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => done(body));
    req.on('error', fail);
  });
}

function reply(path: string, req: IncomingMessage, body: string, user: CodeMieUser): Reply {
  if (req.method === 'POST' && path === EVENT_HOOKS_PATH) {
    // Accepted for the request's project, with the publication echo the CLI verifies before it acknowledges.
    const project = req.headers['x-codemie-project'] as string | undefined;
    return {
      status: 200,
      headers: {
        'x-codemie-publication-contract': (req.headers['x-codemie-publication-contract'] as string | undefined) ?? '1',
        'x-codemie-destination': 'project',
        ...(project ? { 'x-codemie-bound-project': project } : {}),
      },
      body: { accepted: body.split('\n').filter(Boolean).length, dropped: 0 },
    };
  }
  if (path === '/v1/user') return { status: 200, body: user };
  if (path.startsWith('/v1/analytics/cli-analytics/classification-policy')) {
    return { status: 200, body: { organizations: [], version: 'v1', publication_contracts: ['1'] } };
  }
  if (path.startsWith('/v1/llm_models')) {
    // One Claude model, so `proxy connect` can configure Claude Desktop against the project.
    return {
      status: 200,
      body: [{ base_name: 'claude-sonnet-4-5', deployment_name: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', enabled: true, provider: 'anthropic' }],
    };
  }
  return { status: 200 };
}

/**
 * Starts the backend on a free loopback port. Its URL serves as the profile's API base as-is (no
 * `/code-assistant-api` suffix): `/v1/user` answers `user`, the classification policy lets the CLI publish, the event
 * hooks are accepted for the request's project, and anything else answers 200.
 */
export async function startMockBackend(user: CodeMieUser): Promise<MockBackend> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      const path = req.url ?? '';
      requests.push({
        method: req.method ?? '',
        path,
        cookie: req.headers.cookie,
        project: req.headers['x-codemie-project'] as string | undefined,
        body,
      });
      const answer = reply(path, req, body, user);
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end(JSON.stringify(answer.body ?? {}));
    } catch (error) {
      // Answered at once, rather than leaving the CLI waiting until the test times out.
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `mock backend: ${error instanceof Error ? error.message : String(error)}` }));
      }
    }
  });
  const url = await new Promise<string>((done) => {
    server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
  });
  return { url, requests, close: () => new Promise((done) => server.close(() => done())) };
}

/** The hook events the backend received, one object per NDJSON line. */
export function deliveredHookEvents(backend: MockBackend): HookEvent[] {
  return backend.requests
    .filter((r) => r.method === 'POST' && r.path === EVENT_HOOKS_PATH)
    .flatMap((r) => r.body.split('\n').filter(Boolean).map((line) => JSON.parse(line) as HookEvent));
}
