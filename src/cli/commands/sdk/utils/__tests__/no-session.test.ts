import { describe, it, expect, vi, afterEach } from 'vitest';

// The real client builders run; only the stored configuration and credentials are faked.
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: vi.fn(async () => ({ provider: 'ai-run-sso', baseUrl: 'https://codemie.test' })) },
}));
vi.mock('@/utils/security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/security.js')>()),
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials: vi.fn(async () => null),
      clearSSOCredentials: vi.fn(async () => undefined),
      retrieveJWTCredentials: vi.fn(async () => null),
    }),
  },
}));

const { getSdkClient, SIGN_IN_MESSAGE } = await import('../cli-utils.js');

describe('getSdkClient with no session', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('prints only the sign-in message and exits 1 in a run that cannot prompt', async () => {
    vi.stubEnv('CODEMIE_AGENT', 'claude');
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as never);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await getSdkClient();

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(SIGN_IN_MESSAGE);
    expect(written).toEqual([]);
  });
});
