/**
 * Run the CLI and its installed SDK against a local HTTP server to verify
 * response-less failures and unreadable workflow save acknowledgments.
 *
 * Isolation: a private CODEMIE_HOME, HOME and working directory per test. The
 * SSO credential is written straight to the file store of that CODEMIE_HOME
 * (no keychain write), keyed by the local server URL.
 *
 * The CLI under test is `<root>/bin/codemie.js`, where <root> is
 * $CLI_ROOT_UNDER_TEST (a checkout with a built `dist/`) or this repository.
 * The variable is not CODEMIE_-prefixed because tests/setup/clean-env.ts
 * removes those from the worker environment.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { AddressInfo } from 'net';
import {
  deriveMachineEncryptionKey,
  deriveUrlStorageKey,
  encryptWithKey,
} from '../../src/utils/credential-crypto.js';

const CLI_ROOT = resolve(process.env.CLI_ROOT_UNDER_TEST || '.');
const CLI_ENTRY = join(CLI_ROOT, 'bin', 'codemie.js');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Async spawn: the redirect server lives in this process, so spawnSync would deadlock. */
function runCli(args: string[], env: Record<string, string>, cwd: string): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
    const inherited: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(CODEMIE_|CLAUDE_|ANTHROPIC_|OTEL_)/i.test(key)) inherited[key] = value;
    }
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { ...inherited, NO_COLOR: '1', FORCE_COLOR: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 25_000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
  });
}

describe('SDK CLI responses over HTTP', () => {
  let server: Server;
  let handleRequest: RequestListener;
  let workDir: string;
  let codemieHome: string;
  let userHome: string;
  let origin: string;

  function run(args: string[]): Promise<CliResult> {
    return runCli(args, {
      CODEMIE_HOME: codemieHome,
      HOME: userHome,
      USERPROFILE: userHome,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    }, join(workDir, 'project'));
  }

  beforeEach(async () => {
    server = createServer((req, res) => handleRequest(req, res));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    workDir = mkdtempSync(join(tmpdir(), 'codemie-sdk-neterr-'));
    codemieHome = join(workDir, 'codemie-home');
    userHome = join(workDir, 'user-home');
    const cwd = join(workDir, 'project');
    for (const dir of [codemieHome, userHome, cwd]) mkdirSync(dir, { recursive: true });

    const baseUrl = `${origin}/code-assistant-api`;
    const profileName = `neterr-${Date.now().toString(36)}`;
    writeFileSync(
      join(codemieHome, 'codemie-cli.config.json'),
      JSON.stringify({
        version: 2,
        activeProfile: profileName,
        profiles: {
          [profileName]: {
            name: profileName,
            provider: 'ai-run-sso',
            authMethod: 'sso',
            codeMieUrl: origin,
            baseUrl,
            model: 'test-model',
          },
        },
      }, null, 2),
    );

    const credentials = {
      cookies: { codemie_access_token: 'local-test-token' },
      apiUrl: baseUrl,
      expiresAt: Date.now() + 60 * 60 * 1000,
    };
    mkdirSync(join(codemieHome, 'credentials'), { recursive: true });
    writeFileSync(
      join(codemieHome, 'credentials', `${deriveUrlStorageKey(baseUrl)}.enc`),
      encryptWithKey(JSON.stringify(credentials), deriveMachineEncryptionKey()),
    );
  });

  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  // @case sdk-network-error-reporting_TC_001
  it('reports ERR_FR_TOO_MANY_REDIRECTS instead of a generic HTTP 500', async () => {
    let redirectRequests = 0;
    handleRequest = (req, res) => {
      redirectRequests += 1;
      res.writeHead(302, { Location: req.url ?? '/' });
      res.end();
    };
    const result = await run(['sdk', 'assistants', 'list', '--projects', 'p', '--page', '0', '--per-page', '5', '--json']);
    const output = result.stdout + result.stderr;
    const diagnostic = `cli=${CLI_ENTRY} status=${result.status} redirects=${redirectRequests}\n${output}`;

    // The command reached the API, followed the redirect loop and failed on it.
    expect(result.status !== 0 && redirectRequests > 1, diagnostic).toBe(true); // repro:precondition

    expect(output, diagnostic).not.toContain('HTTP 500'); // repro:symptom
    expect(output, diagnostic).toContain('ERR_FR_TOO_MANY_REDIRECTS'); // repro:symptom
  });

  describe.each([
    { command: 'create', args: ['create'], write: 'POST /v1/workflows', outcome: 'created', check: 'list' },
    { command: 'update', args: ['update', 'wf-1'], write: 'PUT /v1/workflows/wf-1', outcome: 'updated', check: 'get' },
  ])('workflows $command', ({ args, write, outcome, check }) => {
    it.each(['JSON', 'HTML'] as const)('handles a %s response to the save request', async (kind) => {
      const workflow = {
        id: 'wf-1',
        name: 'Test workflow',
        project: 'p',
        mode: 'Sequential',
        shared: false,
        yaml_config: 'states: []\n',
      };
      const ack = { id: workflow.id, message: 'Workflow saved' };
      const read = 'GET /v1/workflows/id/wf-1';
      const requests: string[] = [];
      handleRequest = (req, res) => {
        const url = new URL(req.url ?? '/', origin);
        const route = `${req.method} ${url.pathname.replace(/^\/code-assistant-api/, '')}`;
        requests.push(route);
        req.resume();

        if (route === read) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(workflow));
        } else if (route === write && url.searchParams.get('error_format') === 'json') {
          if (kind === 'HTML') {
            res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>Fixture sign-in page</body></html>');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(ack));
          }
        } else {
          res.writeHead(500).end('Unexpected fixture request');
        }
      };

      const result = await run([
        'sdk', 'workflows', ...args, '--data', JSON.stringify(workflow), '--format', 'json',
      ]);
      const diagnostic = `cli=${CLI_ENTRY} ${JSON.stringify(result)}`;
      expect(requests, diagnostic).toEqual(check === 'get' ? [read, write] : [write]);

      if (kind === 'JSON') {
        expect(result.status, diagnostic).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject(ack);
      } else {
        expect(result.status, diagnostic).toBe(1);
        expect(result.stdout, diagnostic).toBe('');
        expect(result.stderr).toContain(`It is unknown whether the workflow was ${outcome}`);
        expect(result.stderr).toContain(`codemie sdk workflows ${check}`);
        expect(result.stderr).not.toContain('Fixture sign-in page');
      }
    });
  });
});
