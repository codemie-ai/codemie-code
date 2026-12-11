import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { createCipheriv, createHash, randomBytes } from 'crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir, hostname, platform, arch } from 'os';
import { join, resolve } from 'path';

const SCRIPT = resolve(__dirname, '../scripts/analytics-cli.js');
const API_URL = 'http://127.0.0.1:1';

function encrypt(plain: string): string {
  const machineId = hostname() + platform() + arch();
  const hex = createHash('sha256').update(machineId).digest('hex');
  const key = createHash('sha256').update(hex).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = cipher.update(plain, 'utf8', 'hex') + cipher.final('hex');
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;
}

describe('analytics-cli resolveAuth expiry', () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'analytics-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'analytics-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function run(cookies: Record<string, string>): string {
    const key = `sso-${createHash('sha256').update(API_URL).digest('hex')}`;
    mkdirSync(join(home, 'credentials'), { recursive: true });
    writeFileSync(
      join(home, 'credentials', `${key}.enc`),
      encrypt(JSON.stringify({ cookies, apiUrl: API_URL, expiresAt: Date.now() - 60_000 }))
    );
    const env = { ...process.env, CODEMIE_HOME: home, CODEMIE_URL: API_URL };
    delete env.CODEMIE_API_KEY;
    const res = spawnSync('node', [SCRIPT, 'summaries'], { env, cwd, encoding: 'utf8', timeout: 20000 });
    return `${res.stdout}${res.stderr}`;
  }

  it('ignores past expiresAt for cookie-only credentials', () => {
    const out = run({ _oauth2_proxy: 'x' });
    expect(out).not.toContain('SSO credentials expired');
    expect(out).not.toContain('No CodeMie credentials found');
    expect(out).toContain('fetch failed'); // the credential was accepted and the script reached the (unreachable) API
  });

  it('reports expiry when codemie_access_token cookie is present', () => {
    const out = run({ codemie_access_token: 'x' });
    expect(out).toContain('SSO credentials expired');
    expect(out).toContain('No CodeMie credentials found');
  });
});

describe('analytics-cli stored JWT origin check', () => {
  const STAND = 'http://127.0.0.1:1';
  const OTHER_ORIGIN = 'http://127.0.0.1:2/code-assistant-api';
  const storageKey = (url: string): string => `sso-${createHash('sha256').update(url).digest('hex')}`;
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'analytics-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'analytics-cwd-'));
    mkdirSync(join(home, 'credentials'), { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeJwt(file: string, apiUrl: unknown): void {
    const record = { token: 'jwt-token-value', apiUrl, expiresAt: Date.now() + 60_000, storedAt: Date.now() };
    writeFileSync(join(home, file), encrypt(JSON.stringify(record)));
  }

  function run(configuredUrl = STAND): string {
    const env = { ...process.env, CODEMIE_HOME: home, CODEMIE_URL: configuredUrl };
    delete env.CODEMIE_API_KEY;
    const res = spawnSync('node', [SCRIPT, 'summaries'], { env, cwd, encoding: 'utf8', timeout: 20000 });
    return `${res.stdout}${res.stderr}`;
  }

  // "fetch failed" means the script got as far as sending a request to the (unreachable) apiUrl.
  function expectNoRequestSent(out: string): void {
    expect(out).toContain('No CodeMie credentials found');
    expect(out).not.toContain('fetch failed');
    expect(out).not.toContain('jwt-token-value');
  }

  it('sends a request when the stored apiUrl is on the configured origin', () => {
    writeJwt(`credentials/jwt-${storageKey(STAND)}.enc`, `${STAND}/code-assistant-api`);
    expect(run()).toContain('fetch failed');
  });

  it('sends nothing when the per-URL JWT record points at another origin', () => {
    writeJwt(`credentials/jwt-${storageKey(STAND)}.enc`, OTHER_ORIGIN);
    expectNoRequestSent(run());
  });

  it('sends nothing when the JWT record under the legacy storage key points at another origin', () => {
    // A configured URL with a path hashes to a raw-URL key that differs from the normalized-origin key.
    const configuredUrl = `${STAND}/ui`;
    writeJwt(`credentials/jwt-${storageKey(configuredUrl)}.enc`, OTHER_ORIGIN);
    expectNoRequestSent(run(configuredUrl));
  });

  it('sends a request when the legacy-key JWT record is on the configured origin', () => {
    const configuredUrl = `${STAND}/ui`;
    writeJwt(`credentials/jwt-${storageKey(configuredUrl)}.enc`, `${STAND}/code-assistant-api`);
    expect(run(configuredUrl)).toContain('fetch failed');
  });

  it('sends nothing when the global JWT record points at another origin', () => {
    writeJwt('credentials/jwt-credentials.enc', OTHER_ORIGIN);
    expectNoRequestSent(run());
  });

  it('does not let a mismatched per-URL record hide a global record on the configured origin', () => {
    writeJwt(`credentials/jwt-${storageKey(STAND)}.enc`, OTHER_ORIGIN);
    writeJwt('credentials/jwt-credentials.enc', `${STAND}/code-assistant-api`);
    expect(run()).toContain('fetch failed');
  });

  it.each([
    ['a missing apiUrl', undefined],
    ['a non-http scheme', 'file:///etc/passwd'],
    ['an unparseable apiUrl', 'not a url'],
    ['a non-string apiUrl', 42],
    ['the same host on another scheme', 'https://127.0.0.1:1/code-assistant-api'],
  ])('sends nothing for %s', (_label, apiUrl) => {
    writeJwt(`credentials/jwt-${storageKey(STAND)}.enc`, apiUrl);
    expectNoRequestSent(run());
  });
});
