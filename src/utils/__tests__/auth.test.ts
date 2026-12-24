/**
 * Unit tests for auth utilities
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConfigurationError, SignInRequiredError } from '../errors.js';

// Mock dependencies
vi.mock('../sdk-client.js', () => ({
  getCodemieClient: vi.fn(),
  HOSTED_WRITE_CLIENT_MARKER: 'codemie-cli'
}));

const mockCodeMieClient = vi.fn();
vi.mock('codemie-sdk', () => ({
  CodeMieClient: class {
    constructor(opts: unknown) {
      mockCodeMieClient(opts);
    }
  }
}));
vi.mock('../system-proxy.js', () => ({ applySystemProxyEnvironment: vi.fn() }));
vi.mock('../network-error-capture.js', () => ({ installNetworkErrorCapture: vi.fn() }));

vi.mock('../../providers/core/registry.js', () => ({
  ProviderRegistry: {
    getSetupSteps: vi.fn()
  }
}));

vi.mock('../../providers/core/auth-validation.js', () => ({
  handleAuthValidationFailure: vi.fn()
}));

describe('Auth Utilities', () => {
  let getCodemieClient: any;
  let ProviderRegistry: any;
  let handleAuthValidationFailure: any;

  beforeEach(async () => {
    // Clear all mocks
    vi.clearAllMocks();

    // Import mocked modules
    const sdkClient = await import('../sdk-client.js');
    const registry = await import('../../providers/core/registry.js');
    const authValidation = await import('../../providers/core/auth-validation.js');

    getCodemieClient = sdkClient.getCodemieClient;
    ProviderRegistry = registry.ProviderRegistry;
    handleAuthValidationFailure = authValidation.handleAuthValidationFailure;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getAuthenticatedClient', () => {
    const mockConfig = {
      provider: 'sso',
      baseUrl: 'https://test.com'
    } as any;

    it('marks the JWT client with the hosted write marker whatever the agent client type', async () => {
      vi.stubEnv('CODEMIE_CLIENT_TYPE', 'codemie-claude');
      vi.stubEnv('CODEMIE_JWT_TOKEN', 'jwt-token');
      const { getAuthenticatedClient } = await import('../auth.js');
      await getAuthenticatedClient({
        ...mockConfig,
        authMethod: 'jwt',
        jwtToken: 'jwt-token'
      });
      vi.unstubAllEnvs();

      expect(mockCodeMieClient).toHaveBeenCalledWith(expect.objectContaining({ clientMarker: 'codemie-cli' }));
      // The SDK uses a ready JWT only as `jwt_token`; under any other key it rejects the options.
      expect(mockCodeMieClient).toHaveBeenCalledWith(expect.objectContaining({ jwt_token: 'jwt-token' }));
    });

    it('should return client when authentication succeeds', async () => {
      const mockClient = { assistants: { list: vi.fn() } } as any;
      getCodemieClient.mockResolvedValue(mockClient);

      const { getAuthenticatedClient } = await import('../auth.js');
      const result = await getAuthenticatedClient(mockConfig);

      expect(result).toBe(mockClient);
      expect(getCodemieClient).toHaveBeenCalledTimes(1);
    });

    it('builds the SSO client without status output when asked to be quiet', async () => {
      getCodemieClient.mockResolvedValue({} as any);

      const { getAuthenticatedClient } = await import('../auth.js');
      await getAuthenticatedClient(mockConfig, { nonInteractive: true, quiet: true });
      await getAuthenticatedClient(mockConfig);

      expect(getCodemieClient.mock.calls).toEqual([[true, mockConfig], [false, mockConfig]]);
    });

    it('should retry after successful re-authentication', async () => {
      const mockClient = { assistants: { list: vi.fn() } } as any;
      const authError = new SignInRequiredError('SSO authentication required. Please run "codemie setup" with SSO provider first.', 'missing');

      getCodemieClient
        .mockRejectedValueOnce(authError)
        .mockResolvedValueOnce(mockClient);

      const mockSetupSteps = {
        validateAuth: vi.fn().mockResolvedValue({ valid: false, error: 'Token expired' })
      };

      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);
      handleAuthValidationFailure.mockResolvedValue(true);

      const { getAuthenticatedClient } = await import('../auth.js');
      const result = await getAuthenticatedClient(mockConfig);

      expect(result).toBe(mockClient);
      expect(getCodemieClient.mock.calls).toEqual([[false, mockConfig], [false, mockConfig]]);
      expect(handleAuthValidationFailure).toHaveBeenCalledWith(
        { valid: false, error: 'Token expired' },
        mockSetupSteps,
        mockConfig
      );
    });

    it('should never prompt for re-authentication in non-interactive mode', async () => {
      const authError = new SignInRequiredError('SSO authentication required. Please run "codemie setup" with SSO provider first.', 'missing');
      getCodemieClient.mockRejectedValue(authError);

      const mockSetupSteps = {
        validateAuth: vi.fn().mockResolvedValue({ valid: false, error: 'Token expired' })
      };
      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);

      const { getAuthenticatedClient } = await import('../auth.js');

      await expect(
        getAuthenticatedClient(mockConfig, { nonInteractive: true })
      ).rejects.toBe(authError);
      expect(handleAuthValidationFailure).not.toHaveBeenCalled();
      expect(mockSetupSteps.validateAuth).not.toHaveBeenCalled();
      expect(getCodemieClient).toHaveBeenCalledTimes(1);
    });

    it('does not prompt for an error that only carries the sign-in wording: the class decides', async () => {
      const lookalike = new ConfigurationError('SSO authentication required. Please run "codemie setup" with SSO provider first.');
      getCodemieClient.mockRejectedValue(lookalike);
      ProviderRegistry.getSetupSteps.mockReturnValue({ validateAuth: vi.fn() });

      const { getAuthenticatedClient } = await import('../auth.js');

      await expect(getAuthenticatedClient(mockConfig)).rejects.toBe(lookalike);
      expect(handleAuthValidationFailure).not.toHaveBeenCalled();
    });

    it('should throw error if re-authentication fails', async () => {
      const authError = new ConfigurationError('SSO authentication required. Please run "codemie setup" with SSO provider first.');

      getCodemieClient.mockRejectedValue(authError);

      const mockSetupSteps = {
        validateAuth: vi.fn().mockResolvedValue({ valid: false, error: 'Token expired' })
      };

      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);
      handleAuthValidationFailure.mockResolvedValue(false);

      const { getAuthenticatedClient } = await import('../auth.js');

      await expect(getAuthenticatedClient(mockConfig)).rejects.toThrow(ConfigurationError);
      expect(getCodemieClient).toHaveBeenCalledTimes(1);
    });

    it('should throw non-auth errors immediately', async () => {
      const networkError = new Error('Network timeout');
      getCodemieClient.mockRejectedValue(networkError);

      const { getAuthenticatedClient } = await import('../auth.js');

      await expect(getAuthenticatedClient(mockConfig)).rejects.toThrow('Network timeout');
      expect(getCodemieClient).toHaveBeenCalledTimes(1);
      expect(ProviderRegistry.getSetupSteps).not.toHaveBeenCalled();
    });
  });

  describe('promptReauthentication', () => {
    const mockConfig = {
      provider: 'sso',
      baseUrl: 'https://test.com'
    } as any;

    it('should return true when re-authentication succeeds', async () => {
      const mockSetupSteps = {
        validateAuth: vi.fn().mockResolvedValue({ valid: false, error: 'Token expired' })
      };

      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);
      handleAuthValidationFailure.mockResolvedValue(true);

      const { promptReauthentication } = await import('../auth.js');
      const result = await promptReauthentication(mockConfig);

      expect(result).toBe(true);
      expect(mockSetupSteps.validateAuth).toHaveBeenCalledWith(mockConfig);
      expect(handleAuthValidationFailure).toHaveBeenCalled();
    });

    it('should throw error when re-authentication fails', async () => {
      const mockSetupSteps = {
        validateAuth: vi.fn().mockResolvedValue({ valid: false, error: 'Token expired' })
      };

      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);
      handleAuthValidationFailure.mockResolvedValue(false);

      const { promptReauthentication } = await import('../auth.js');

      await expect(promptReauthentication(mockConfig)).rejects.toThrow(
        'Authentication expired. Please re-authenticate.'
      );
    });

    it('should throw error when setup steps not available', async () => {
      ProviderRegistry.getSetupSteps.mockReturnValue(null);

      const { promptReauthentication } = await import('../auth.js');

      await expect(promptReauthentication(mockConfig)).rejects.toThrow(ConfigurationError);
      expect(handleAuthValidationFailure).not.toHaveBeenCalled();
    });

    it('should throw error when validateAuth not available', async () => {
      const mockSetupSteps = {}; // No validateAuth method

      ProviderRegistry.getSetupSteps.mockReturnValue(mockSetupSteps);

      const { promptReauthentication } = await import('../auth.js');

      await expect(promptReauthentication(mockConfig)).rejects.toThrow(ConfigurationError);
      expect(handleAuthValidationFailure).not.toHaveBeenCalled();
    });
  });
});
