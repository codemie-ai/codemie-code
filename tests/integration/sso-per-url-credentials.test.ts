/**
 * Integration Tests: SSO Per-URL Credential Management
 *
 * Tests the complete flow of storing, retrieving, and validating
 * SSO credentials per base URL without hitting actual APIs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import { setupTestIsolation } from '../helpers/test-isolation.js';

// Mock SSO HTTP client to avoid real API calls
vi.mock('../../src/providers/plugins/sso/sso.http-client.js', () => ({
  fetchCodeMieModels: vi.fn().mockResolvedValue(['test-model-1', 'test-model-2']),
  fetchCodeMieUserInfo: vi.fn().mockResolvedValue({
    userId: 'test-user',
    applications: ['test-app']
  }),
  CODEMIE_ENDPOINTS: {
    MODELS: '/v1/llm_models?include_all=true',
    USER_SETTINGS_AVAILABLE: '/v1/settings/user/available',
    USER: '/v1/user',
    ADMIN_APPLICATIONS: '/v1/admin/applications',
    METRICS: '/v1/metrics',
    AUTH_LOGIN: '/v1/auth/login'
  }
}));

// The hook path reads the proxy daemon state and verifies the login's owner by email; both are
// outside the credential resolution under test, so they are stubbed (no state file, no network).
vi.mock('../../src/cli/commands/proxy/daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/commands/proxy/daemon-manager.js')>()),
  readState: vi.fn(async () => null),
}));
vi.mock('../../src/providers/core/credential-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/core/credential-owner.js')>()),
  withVerifiedOwner: vi.fn(async (auth: unknown) => auth),
}));

import { CredentialStore } from '../../src/utils/security.js';
import {
  resolveSSOAuthForUrl,
  resolveSSOAuth,
  resolveAnalyticsSSOAuth,
  storeSSOAuth,
  clearSSOAuth,
} from '../../src/providers/plugins/sso/auth/index.js';
import { resolveHookCredentials } from '../../src/agents/core/hook-credentials.js';
import { readState } from '../../src/cli/commands/proxy/daemon-manager.js';
import type { DaemonState } from '../../src/cli/commands/proxy/daemon-manager.js';
import type { CookieSSOAuth } from '../../src/providers/plugins/sso/auth/index.js';
import { SSOSetupSteps } from '../../src/providers/plugins/sso/sso.setup-steps.js';
import { CODEMIE_ENDPOINTS } from '../../src/providers/plugins/sso/sso.http-client.js';
import type { SSOCredentials } from '../../src/providers/core/types.js';
import type { CodeMieConfigOptions } from '../../src/env/types.js';

// Test fixtures
const TEST_BASE_URL_1 = 'https://codemie-test1.example.com';
const TEST_BASE_URL_2 = 'https://codemie-test2.example.com';
const TEST_API_URL_1 = `${TEST_BASE_URL_1}/code-assistant-api`;
const TEST_API_URL_2 = `${TEST_BASE_URL_2}/code-assistant-api`;

// Build an unsigned JWT whose exp (ms) matches the credential expiresAt
function makeJwt(expMs: number): string {
  const enc = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ exp: Math.floor(expMs / 1000) })}.sig`;
}

const VALID_EXPIRES_AT = Date.now() + 24 * 60 * 60 * 1000; // 24 hours from now
const EXPIRED_AT = Date.now() - 60 * 60 * 1000; // 1 hour ago

const VALID_CREDENTIALS_1: SSOCredentials = {
  cookies: { session: 'test-session-1', codemie_access_token: makeJwt(VALID_EXPIRES_AT) },
  apiUrl: TEST_API_URL_1,
  expiresAt: VALID_EXPIRES_AT
};

const VALID_CREDENTIALS_2: SSOCredentials = {
  cookies: { session: 'test-session-2' },
  apiUrl: TEST_API_URL_2,
  expiresAt: Date.now() + 24 * 60 * 60 * 1000
};

const EXPIRED_CREDENTIALS: SSOCredentials = {
  cookies: { session: 'expired-session', codemie_access_token: makeJwt(EXPIRED_AT) },
  apiUrl: TEST_API_URL_1,
  expiresAt: EXPIRED_AT
};

// Cookie-only session (no codemie_access_token): no locally known expiry
const COOKIE_ONLY_CREDENTIALS: SSOCredentials = {
  cookies: { session: 'cookie-only-session' },
  apiUrl: TEST_API_URL_1,
  expiresAt: EXPIRED_AT
};

const GLOBAL_CREDENTIALS: SSOCredentials = {
  cookies: { session: 'global-session' },
  apiUrl: TEST_API_URL_1,
  expiresAt: Date.now() + 12 * 60 * 60 * 1000 // 12 hours from now
};

describe('SSO Per-URL Credential Management', () => {
  // Setup isolated CODEMIE_HOME for this test suite
  setupTestIsolation();

  describe('API Endpoints', () => {
    it('should include include_all=true parameter in MODELS endpoint', () => {
      expect(CODEMIE_ENDPOINTS.MODELS).toBe('/v1/llm_models?include_all=true');
    });

    it('should have correct endpoint paths for all API endpoints', () => {
      expect(CODEMIE_ENDPOINTS.USER_SETTINGS_AVAILABLE).toBe('/v1/settings/user/available');
      expect(CODEMIE_ENDPOINTS.USER).toBe('/v1/user');
      expect(CODEMIE_ENDPOINTS.ADMIN_APPLICATIONS).toBe('/v1/admin/applications');
      expect(CODEMIE_ENDPOINTS.METRICS).toBe('/v1/metrics');
      expect(CODEMIE_ENDPOINTS.AUTH_LOGIN).toBe('/v1/auth/login');
    });
  });

  beforeEach(async () => {
    // Ensure credentials directory exists
    const credentialsDir = join(homedir(), '.codemie', 'credentials');
    await mkdir(credentialsDir, { recursive: true });

    // Clean up any test credentials from previous test run
    const store = CredentialStore.getInstance();
    await store.clearSSOCredentials(); // Clear global
    await store.clearSSOCredentials(TEST_BASE_URL_1);
    await store.clearSSOCredentials(TEST_BASE_URL_2);
  });

  afterEach(async () => {
    // Clean up test credentials
    const store = CredentialStore.getInstance();
    try {
      await store.clearSSOCredentials(); // Clear global
      await store.clearSSOCredentials(TEST_BASE_URL_1);
      await store.clearSSOCredentials(TEST_BASE_URL_2);
    } catch {
      // Ignore cleanup errors
    }

    // Clear all mocks
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe('CredentialStore - Per-URL Storage', () => {
    it('should store and retrieve credentials for specific URL', async () => {
      const store = CredentialStore.getInstance();

      // Store credentials for URL 1
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      // Retrieve credentials for URL 1
      const retrieved = await store.retrieveSSOCredentials(TEST_BASE_URL_1);

      expect(retrieved).toMatchObject({
        apiUrl: TEST_API_URL_1,
        cookies: { session: 'test-session-1' }
      });
      expect(retrieved?.expiresAt).toBeGreaterThan(Date.now());
    });

    it('should store credentials for multiple URLs independently', async () => {
      const store = CredentialStore.getInstance();

      // Store credentials for two different URLs
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);
      await store.storeSSOCredentials(VALID_CREDENTIALS_2, TEST_BASE_URL_2);

      // Retrieve and verify each one independently
      const creds1 = await store.retrieveSSOCredentials(TEST_BASE_URL_1);
      const creds2 = await store.retrieveSSOCredentials(TEST_BASE_URL_2);

      expect(creds1?.cookies.session).toBe('test-session-1');
      expect(creds2?.cookies.session).toBe('test-session-2');
      expect(creds1?.apiUrl).toBe(TEST_API_URL_1);
      expect(creds2?.apiUrl).toBe(TEST_API_URL_2);
    });

    it('should fallback to global credentials when URL-specific not found', async () => {
      const store = CredentialStore.getInstance();

      // Store only global credentials
      await store.storeSSOCredentials(GLOBAL_CREDENTIALS);

      // Try to retrieve for specific URL (should fallback to global via SSO)
      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1);

      expect(retrieved).toMatchObject({
        apiUrl: TEST_API_URL_1,
        cookies: { session: 'global-session' }
      });
    });

    it('should not fallback if URLs do not match', async () => {
      const store = CredentialStore.getInstance();

      // Store global credentials for URL 1
      await store.storeSSOCredentials(VALID_CREDENTIALS_1);

      // Try to retrieve for URL 2 (should not fallback - URL mismatch)
      const retrieved = await store.retrieveSSOCredentials(TEST_BASE_URL_2);

      expect(retrieved).toBeNull();
    });

    it('should clear credentials for specific URL', async () => {
      const store = CredentialStore.getInstance();

      // Store credentials for two URLs
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);
      await store.storeSSOCredentials(VALID_CREDENTIALS_2, TEST_BASE_URL_2);

      // Clear credentials for URL 1
      await store.clearSSOCredentials(TEST_BASE_URL_1);

      // URL 1 should be cleared
      const creds1 = await store.retrieveSSOCredentials(TEST_BASE_URL_1);
      expect(creds1).toBeNull();

      // URL 2 should still exist
      const creds2 = await store.retrieveSSOCredentials(TEST_BASE_URL_2);
      expect(creds2).not.toBeNull();
    });
  });

  describe('CodeMieSSO - URL Normalization', () => {
    it('should normalize API URL to base URL when retrieving credentials', async () => {
      const store = CredentialStore.getInstance();

      // Store credentials with base URL
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      // Retrieve using full API URL (should normalize to base)
      const retrieved = await resolveSSOAuthForUrl(TEST_API_URL_1);

      expect(retrieved).not.toBeNull();
      expect(retrieved?.apiUrl).toBe(TEST_API_URL_1);
    });

    it('should handle URLs with trailing slashes', async () => {
      const store = CredentialStore.getInstance();

      // Store with base URL
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      // Retrieve with trailing slash
      const retrieved = await resolveSSOAuthForUrl(`${TEST_BASE_URL_1}/`);

      expect(retrieved).not.toBeNull();
    });

    it('should handle URLs with different paths', async () => {
      const store = CredentialStore.getInstance();

      // Store with base URL
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      // Retrieve with different path
      const retrieved = await resolveSSOAuthForUrl(`${TEST_BASE_URL_1}/some/path`);

      expect(retrieved).not.toBeNull();
    });
  });

  describe('SSOSetupSteps - Validation', () => {

    it('should validate credentials successfully when stored', async () => {
      const store = CredentialStore.getInstance();
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const result = await SSOSetupSteps.validateAuth!(config);

      expect(result.valid).toBe(true);
      expect(result.expiresAt).toBeGreaterThan(Date.now());
    });

    it('should fail validation when credentials not found', async () => {
      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const result = await SSOSetupSteps.validateAuth!(config);

      expect(result.valid).toBe(false);
      expect(result.error).toContain('No SSO credentials found');
    });

    it('should fail validation when credentials are expired', async () => {
      const store = CredentialStore.getInstance();
      await store.storeSSOCredentials(EXPIRED_CREDENTIALS, TEST_BASE_URL_1);

      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const result = await SSOSetupSteps.validateAuth!(config);

      expect(result.valid).toBe(false);
      expect(result.error).toContain('No SSO credentials found');
    });

    it('should return correct auth status for valid credentials', async () => {
      const store = CredentialStore.getInstance();
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const status = await SSOSetupSteps.getAuthStatus!(config);

      expect(status.authenticated).toBe(true);
      expect(status.expiresAt).toBeGreaterThan(Date.now());
      expect(status.apiUrl).toBe(TEST_API_URL_1);
    });

    it('should return unauthenticated status when no credentials', async () => {
      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const status = await SSOSetupSteps.getAuthStatus!(config);

      expect(status.authenticated).toBe(false);
      expect(status.expiresAt).toBeUndefined();
      expect(status.apiUrl).toBeUndefined();
    });
  });

  describe('Multi-URL Profile Scenarios', () => {
    it('should handle multiple profiles with different URLs', async () => {
      const store = CredentialStore.getInstance();

      // Setup: Store credentials for two different instances
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);
      await store.storeSSOCredentials(VALID_CREDENTIALS_2, TEST_BASE_URL_2);

      const config1: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const config2: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_2,
        baseUrl: TEST_API_URL_2,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      // Both profiles should have valid auth status
      const status1 = await SSOSetupSteps.getAuthStatus!(config1);
      const status2 = await SSOSetupSteps.getAuthStatus!(config2);

      expect(status1.authenticated).toBe(true);
      expect(status1.apiUrl).toBe(TEST_API_URL_1);

      expect(status2.authenticated).toBe(true);
      expect(status2.apiUrl).toBe(TEST_API_URL_2);
    });

    it('should not mix credentials between different URLs', async () => {
      const store = CredentialStore.getInstance();

      // Store credentials for URL 1 only
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      const config2: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_2,
        baseUrl: TEST_API_URL_2,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      // URL 2 should not have credentials
      const status2 = await SSOSetupSteps.getAuthStatus!(config2);
      expect(status2.authenticated).toBe(false);
    });
  });

  describe('Credential Expiration Handling', () => {
    it('should automatically clear expired credentials on retrieval', async () => {
      const store = CredentialStore.getInstance();

      // Store expired credentials
      await store.storeSSOCredentials(EXPIRED_CREDENTIALS, TEST_BASE_URL_1);

      // Retrieve should return null and clear the expired credentials
      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1);
      expect(retrieved).toBeNull();

      // Verify credentials were actually cleared
      const retrievedAgain = await store.retrieveSSOCredentials(TEST_BASE_URL_1);
      expect(retrievedAgain).toBeNull();
    });

    it('should not clear or expire cookie-only credentials locally', async () => {
      const store = CredentialStore.getInstance();

      await store.storeSSOCredentials(COOKIE_ONLY_CREDENTIALS, TEST_BASE_URL_1);

      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1);
      expect(retrieved).not.toBeNull();
      expect((retrieved as CookieSSOAuth).cookies.session).toBe('cookie-only-session');

      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const result = await SSOSetupSteps.validateAuth!(config);
      expect(result.valid).toBe(true);
      expect(result.expiresAt).toBeUndefined();

      const status = await SSOSetupSteps.getAuthStatus!(config);
      expect(status.authenticated).toBe(true);
      expect(status.expiresAt).toBeUndefined();
    });

    it('should calculate remaining time correctly', async () => {
      const store = CredentialStore.getInstance();

      // Create credentials expiring in 1 hour
      const oneHourFromNow = Date.now() + 60 * 60 * 1000;
      const credentials: SSOCredentials = {
        cookies: { session: 'test', codemie_access_token: makeJwt(oneHourFromNow) },
        apiUrl: TEST_API_URL_1,
        expiresAt: oneHourFromNow
      };

      await store.storeSSOCredentials(credentials, TEST_BASE_URL_1);

      const config: CodeMieConfigOptions = {
        provider: 'ai-run-sso',
        codeMieUrl: TEST_BASE_URL_1,
        baseUrl: TEST_API_URL_1,
        apiKey: 'sso-provided',
        model: 'test-model'
      };

      const status = await SSOSetupSteps.getAuthStatus!(config);

      expect(status.authenticated).toBe(true);
      expect(status.expiresAt).toBe(oneHourFromNow);

      // Verify it's approximately 1 hour (allow 1 second margin for test execution)
      const remainingMs = status.expiresAt! - Date.now();
      expect(remainingMs).toBeGreaterThan(59 * 60 * 1000); // At least 59 minutes
      expect(remainingMs).toBeLessThan(61 * 60 * 1000); // At most 61 minutes
    });
  });

  describe('Unified resolver - one stored SSO JWT for every consumer', () => {
    // @case sso-plugin-authenticate-requests-with_TC_003
    it('resolves the same bearer token through the URL, profile, hook and analytics entry points', async () => {
      const token = makeJwt(VALID_EXPIRES_AT);
      try {
        const stored = await storeSSOAuth({ success: true, apiUrl: TEST_API_URL_1, jwt: token }, TEST_BASE_URL_1);
        expect(stored?.type).toBe('jwt');

        // The JWT slot for the URL holds the token (jwt-<storage key>)
        const record = await CredentialStore.getInstance().retrieveJWTCredentials(TEST_BASE_URL_1);
        expect(record?.token).toBe(token);
        expect(record?.authType).toBe('jwt');

        vi.mocked(readState).mockResolvedValue({ targetUrl: TEST_BASE_URL_1 } as DaemonState);
        const profileConfig: CodeMieConfigOptions = {
          provider: 'ai-run-sso',
          codeMieUrl: TEST_BASE_URL_1,
          baseUrl: TEST_API_URL_1,
          apiKey: 'sso-provided',
          model: 'test-model'
        };

        const consumers = {
          url: await resolveSSOAuthForUrl(TEST_API_URL_1),
          profile: await resolveSSOAuth(profileConfig),
          hook: await resolveHookCredentials(),
          analytics: await resolveAnalyticsSSOAuth(TEST_BASE_URL_1, {}),
        };

        for (const auth of Object.values(consumers)) {
          expect(auth?.type).toBe('jwt');
          expect(auth?.headers).toEqual({ authorization: `Bearer ${token}` });
        }
        expect(readState).toHaveBeenCalled();
      } finally {
        await clearSSOAuth(TEST_BASE_URL_1);
        // Back to the module mock's default (no daemon state), so later tests do not depend on order.
        vi.mocked(readState).mockReset();
      }
    });
  });

  describe('Backward Compatibility - Global Credentials', () => {
    it('should still support global credentials when no URL specified', async () => {
      const store = CredentialStore.getInstance();

      // Store global credentials (no URL)
      await store.storeSSOCredentials(GLOBAL_CREDENTIALS);

      // Retrieve without URL
      const retrieved = await store.retrieveSSOCredentials();

      expect(retrieved).toMatchObject({
        apiUrl: TEST_API_URL_1,
        cookies: { session: 'global-session' }
      });
    });

    it('should prefer URL-specific over global when both exist', async () => {
      const store = CredentialStore.getInstance();

      // Store both global and URL-specific credentials
      await store.storeSSOCredentials(GLOBAL_CREDENTIALS);
      await store.storeSSOCredentials(VALID_CREDENTIALS_1, TEST_BASE_URL_1);

      // Should get URL-specific credentials
      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1);

      expect((retrieved as CookieSSOAuth).cookies.session).toBe('test-session-1');
    });

    it('should fallback to global if URL-specific not found and URLs match', async () => {
      const store = CredentialStore.getInstance();

      // Store only global credentials for URL 1
      await store.storeSSOCredentials(VALID_CREDENTIALS_1);

      // Retrieve for URL 1 (should fallback to global)
      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1);

      expect(retrieved).not.toBeNull();
      expect((retrieved as CookieSSOAuth).cookies.session).toBe('test-session-1');
    });

    it('should not fallback to global if allowFallback is false', async () => {
      const store = CredentialStore.getInstance();

      // Store only global credentials
      await store.storeSSOCredentials(VALID_CREDENTIALS_1);

      // Retrieve with allowFallback=false
      const retrieved = await resolveSSOAuthForUrl(TEST_BASE_URL_1, { allowGlobalFallback: false });

      expect(retrieved).toBeNull();
    });
  });
});
