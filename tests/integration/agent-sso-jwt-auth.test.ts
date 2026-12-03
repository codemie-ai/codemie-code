/**
 * Stored SSO JWT against live stands: the SDK client and the proxy authenticate with it.
 *
 * Run with: npx vitest run --project agent tests/integration/agent-sso-jwt-auth.test.ts
 * Local only, never CI. Each stand is configured only through env vars (.env.test.local):
 *   default stand:          CI_CODEMIE_URL, CI_CODEMIE_AUTH_URL, CI_CODEMIE_USERNAME,
 *                           CI_CODEMIE_PASSWORD, CI_CODEMIE_AUTH_CLIENT_ID (or CI_CODEMIE_JWT_TOKEN)
 *   cookie-stripping stand: CI_CODEMIE_DZ_URL, CI_CODEMIE_DZ_AUTH_URL, CI_CODEMIE_DZ_USERNAME,
 *                           CI_CODEMIE_DZ_PASSWORD, CI_CODEMIE_DZ_AUTH_CLIENT_ID
 * A stand whose vars are unset, or which cannot be reached (VPN), is skipped with the reason.
 *
 * The token comes from a Keycloak password grant and is stored the way a login callback that
 * carries only an Authorization value stores it (storeSSOAuth with a `jwt`). Credentials live
 * in an isolated CODEMIE_HOME file store (keytar mocked away) and are never written elsewhere.
 */

import '../setup/load-test-env.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchJwtToken, getCodemieTestModel, type JwtAuthSettings } from '../helpers/index.js';

// The login lives in the isolated file store, never in the OS keychain.
vi.mock('keytar', () => {
  throw new Error('no keychain in this test');
});
// A rejected request must not open a browser sign-in on the developer's machine.
vi.mock('../../src/providers/plugins/sso/sso.detached-login.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/plugins/sso/sso.detached-login.js')>()),
  startDetachedSsoLogin: vi.fn(async () => 'started'),
}));

const GATEWAY_KEY = 'gw-agent-sso-jwt';

interface Stand {
  label: string;
  url: string | undefined;
  /** Undefined: the default stand's fetchJwtToken() behavior (incl. the CI_CODEMIE_JWT_TOKEN shortcut). */
  auth: JwtAuthSettings | undefined;
  /** Env vars that must be set for this stand; empty when it is configured. */
  missing: string[];
}

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function missingVars(names: string[]): string[] {
  return names.filter((name) => !env(name));
}

const STANDS: Stand[] = [
  {
    label: 'default stand (cookies and Authorization on the login callback)',
    url: env('CI_CODEMIE_URL')?.replace(/\/$/, ''),
    auth: undefined,
    missing: env('CI_CODEMIE_JWT_TOKEN')
      ? missingVars(['CI_CODEMIE_URL'])
      : missingVars(['CI_CODEMIE_URL', 'CI_CODEMIE_AUTH_URL', 'CI_CODEMIE_USERNAME', 'CI_CODEMIE_PASSWORD']),
  },
  {
    label: 'cookie-stripping stand (Authorization only)',
    url: env('CI_CODEMIE_DZ_URL')?.replace(/\/$/, ''),
    auth: {
      authUrl: env('CI_CODEMIE_DZ_AUTH_URL'),
      username: env('CI_CODEMIE_DZ_USERNAME'),
      password: env('CI_CODEMIE_DZ_PASSWORD'),
      clientId: env('CI_CODEMIE_DZ_AUTH_CLIENT_ID'),
    },
    missing: missingVars(['CI_CODEMIE_DZ_URL', 'CI_CODEMIE_DZ_AUTH_URL', 'CI_CODEMIE_DZ_USERNAME', 'CI_CODEMIE_DZ_PASSWORD']),
  },
];

/** null when the stand answers at all (any HTTP status); otherwise why it is unreachable. */
async function unreachableReason(url: string): Promise<string | null> {
  try {
    await fetch(`${url}/code-assistant-api/v1/user`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return null;
  } catch (error) {
    return `stand unreachable (VPN or allowlist?): ${error instanceof Error ? error.message : String(error)}`;
  }
}

function writeStandProfile(home: string, url: string): void {
  const name = 'sso-jwt-autotest';
  const config = {
    version: 2,
    activeProfile: name,
    profiles: {
      [name]: {
        name,
        provider: 'ai-run-sso',
        authMethod: 'sso',
        codeMieUrl: url,
        baseUrl: `${url}/code-assistant-api`,
        apiKey: 'sso-authenticated',
        model: getCodemieTestModel(),
        timeout: 300,
        debug: false,
      },
    },
  };
  writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify(config, null, 2), 'utf-8');
}

describe('Stored SSO JWT authenticates live consumers [local only]', () => {
  let home: string;
  let workspace: string;
  let previousCwd: string;
  const savedEnv: Record<string, string | undefined> = {};

  type AuthModule = typeof import('../../src/providers/plugins/sso/auth/index.js');
  type SdkModule = typeof import('../../src/utils/sdk-client.js');
  type ProxyModule = typeof import('../../src/providers/plugins/sso/proxy/sso.proxy.js');
  type CryptoModule = typeof import('../../src/utils/credential-crypto.js');
  let auth: AuthModule;
  let sdk: SdkModule;
  let proxyModule: ProxyModule;
  let crypto: CryptoModule;

  beforeAll(async () => {
    // A codemie wrapper session exports CODEMIE_* vars that would override the test profile.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('CODEMIE_')) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    home = mkdtempSync(join(tmpdir(), 'codemie-sso-jwt-home-'));
    // No repository-local .codemie config may shadow the test profile.
    workspace = mkdtempSync(join(tmpdir(), 'codemie-sso-jwt-ws-'));
    process.env.CODEMIE_HOME = home;
    previousCwd = process.cwd();
    process.chdir(workspace);

    // Imported after CODEMIE_HOME is set: the credential store fixes its directory on import.
    auth = await import('../../src/providers/plugins/sso/auth/index.js');
    sdk = await import('../../src/utils/sdk-client.js');
    proxyModule = await import('../../src/providers/plugins/sso/proxy/sso.proxy.js');
    crypto = await import('../../src/utils/credential-crypto.js');
    await import('../../src/providers/plugins/sso/index.js'); // register the SSO provider
    await import('../../src/providers/plugins/sso/proxy/plugins/index.js'); // register core plugins
  });

  afterAll(() => {
    process.chdir(previousCwd);
    delete process.env.CODEMIE_HOME;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  describe.each(STANDS)('$label', (stand) => {
    // @case sso-plugin-authenticate-requests-with_TC_002
    it('the SDK client and the proxy reach /v1/user with the stored SSO JWT', async (ctx) => {
      const url = stand.url;
      if (stand.missing.length > 0 || !url) {
        ctx.skip(`set ${stand.missing.join(', ')} in .env.test.local to run this stand`);
        return;
      }
      const unreachable = await unreachableReason(url);
      if (unreachable) {
        ctx.skip(unreachable);
        return;
      }

      const token = await fetchJwtToken(stand.auth);
      const stored = await auth.storeSSOAuth(
        { success: true, apiUrl: `${url}/code-assistant-api`, jwt: token },
        url,
      );
      expect(stored?.type).toBe('jwt');
      expect(existsSync(join(home, 'credentials', `jwt-${crypto.deriveUrlStorageKey(url)}.enc`))).toBe(true);

      let proxy: InstanceType<ProxyModule['CodeMieProxy']> | undefined;
      try {
        // SDK client built from the SSO profile
        writeStandProfile(home, url);
        const client = await sdk.getCodemieClient(true);
        const me = await client.users.aboutMe();
        expect(typeof me.user_id).toBe('string');
        expect(me.user_id.length).toBeGreaterThan(0);

        // In-process proxy aimed at the stand
        proxy = new proxyModule.CodeMieProxy({
          targetApiUrl: `${url}/code-assistant-api`,
          provider: 'ai-run-sso',
          gatewayKey: GATEWAY_KEY,
          timeout: 60,
        });
        const { url: proxyUrl } = await proxy.start();
        const res = await fetch(`${proxyUrl}/v1/user`, {
          headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
          redirect: 'manual',
        });

        expect(res.status).toBe(200);
        expect(res.headers.get('location')).toBeNull();
        expect(res.headers.get('content-type')).toContain('application/json');
        const user = (await res.json()) as { user_id?: string };
        // Both consumers authenticate as the same account the token belongs to
        expect(user.user_id).toBe(me.user_id);
      } finally {
        await proxy?.stop();
        await auth.clearSSOAuth(url);
      }
    });
  });
});
