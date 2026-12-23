import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The cookie login stored for a URL (the resolver's per-URL read); no JWT and no global-slot login.
const getStoredCredentials = vi.hoisted(() => vi.fn());

vi.mock('@/utils/security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/security.js')>()),
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials: async (url?: string): Promise<unknown> =>
        url === undefined ? null : ((await getStoredCredentials(url)) ?? null),
      retrieveJWTCredentials: async (): Promise<unknown> => null,
      clearSSOCredentials: vi.fn(),
      clearJWTCredentials: vi.fn(),
    }),
  },
}));
vi.mock('@/utils/processes.js', () => ({
  spawnDetached: vi.fn(() => 4242),
  isProcessAlive: vi.fn(() => true),
}));
// The sign-in child script is built to dist/; from src/ it is missing, which would fail every spawn.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn((path: string) => String(path).endsWith('sso-login.js') || actual.existsSync(path)) };
});
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ensureCodeMieSsoAuth } from '../sso.auth-gate.js';
import { markAnalyticsAuthInvalid, getAnalyticsAuthStatus } from '@/utils/analytics-auth-status.js';
import { isProcessAlive, spawnDetached } from '@/utils/processes.js';
import { startDetachedSsoLogin } from '../sso.detached-login.js';

const BASE_URL = 'https://codemie.example.com';
const configured = { provider: 'ai-run-sso', ssoUrl: BASE_URL, syncApiUrl: BASE_URL };

describe('ensureCodeMieSsoAuth with the real sign-in lock', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations: restore the module mock's default, every sign-in process alive.
    vi.mocked(isProcessAlive).mockImplementation(() => true);
    previousHome = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'codemie-auth-gate-lock-'));
    process.env.CODEMIE_HOME = home;
    // The gate resolves the profile URL from the environment; an inherited profile would replace BASE_URL.
    vi.stubEnv('CODEMIE_PROFILE_CONFIG', undefined);
    getStoredCredentials.mockResolvedValue({ cookies: { a: 'b' } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (previousHome === undefined) {
      delete process.env.CODEMIE_HOME;
    } else {
      process.env.CODEMIE_HOME = previousHome;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('clears a marker older than the last sign-in while the lock belongs to a newer in-progress attempt', async () => {
    await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
    const marker = await getAnalyticsAuthStatus();
    // An earlier sign-in newer than the marker, and a lock that now belongs to an unfinished attempt.
    writeFileSync(
      join(home, 'sso-login.lock'),
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), lastSucceededAt: marker!.detectedAt + 1 })
    );

    expect(await ensureCodeMieSsoAuth(configured)).toEqual({ ok: true });
    expect(existsSync(join(home, 'analytics-auth-status.json'))).toBe(false);
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('keeps a marker written after the earlier sign-in even though a newer attempt holds the lock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(2_000_000);
    await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
    writeFileSync(
      join(home, 'sso-login.lock'),
      JSON.stringify({ pid: process.pid, startedAt: 2_000_000, lastSucceededAt: 1_000_000 })
    );

    const result = await ensureCodeMieSsoAuth(configured);

    expect(result).toMatchObject({ ok: false, loginOutcome: 'in-progress' });
    expect(existsSync(join(home, 'analytics-auth-status.json'))).toBe(true);
  });

  it('starts a sign-in for a prompt while background sign-ins are backing off', async () => {
    await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
    // An unanswered attempt three minutes ago, its child gone: background callers wait 15 minutes.
    writeFileSync(
      join(home, 'sso-login.lock'),
      JSON.stringify({ pid: 999_999, startedAt: Date.now() - 180_000, failedAt: Date.now() - 60_000, url: BASE_URL })
    );
    vi.mocked(isProcessAlive).mockImplementation((pid: number) => pid !== 999_999);
    expect(await startDetachedSsoLogin(BASE_URL, 'background')).toBe('cooldown');

    const result = await ensureCodeMieSsoAuth(configured);

    expect(result).toMatchObject({ ok: false, loginOutcome: 'started' });
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('starts the next test with every sign-in process alive again', () => {
    expect(isProcessAlive(999_999)).toBe(true);
  });

  describe('a sign-in on another CodeMie URL', () => {
    const OTHER_URL = 'https://other.example.com';

    it('does not clear this profile\'s stale marker', async () => {
      await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
      const marker = await getAnalyticsAuthStatus();
      writeFileSync(
        join(home, 'sso-login.lock'),
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), succeededAt: marker!.detectedAt + 1, url: OTHER_URL })
      );

      const result = await ensureCodeMieSsoAuth(configured);

      expect(result.ok).toBe(false);
      expect(existsSync(join(home, 'analytics-auth-status.json'))).toBe(true);
    });

    it('still clears the marker for a sign-in on this profile\'s own URL', async () => {
      await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
      const marker = await getAnalyticsAuthStatus();
      writeFileSync(
        join(home, 'sso-login.lock'),
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), succeededAt: marker!.detectedAt + 1, url: `${BASE_URL}/` })
      );

      expect(await ensureCodeMieSsoAuth(configured)).toEqual({ ok: true });
      expect(existsSync(join(home, 'analytics-auth-status.json'))).toBe(false);
    });

    it('does not clear it through a carried-forward stamp made for the other URL', async () => {
      await markAnalyticsAuthInvalid('HTTP 401', BASE_URL);
      const marker = await getAnalyticsAuthStatus();
      writeFileSync(
        join(home, 'sso-login.lock'),
        JSON.stringify({
          pid: process.pid,
          startedAt: Date.now(),
          url: BASE_URL,
          lastSucceededAt: marker!.detectedAt + 1,
          lastSucceededUrl: OTHER_URL,
        })
      );

      const result = await ensureCodeMieSsoAuth(configured);

      expect(result.ok).toBe(false);
      expect(existsSync(join(home, 'analytics-auth-status.json'))).toBe(true);
    });
  });
});
