/**
 * CliVersionGateCheck contract tests.
 *
 * Pins the pass / fail / info branches of the gateway version-floor check: the floor comes from
 * the version-gate cache only (there is no embedded fallback — any CLI shipping this check is at
 * or above any constant baked into it, so a constant could never fail the comparison), and an
 * unreadable CLI version, a missing/unusable cache, or a throwing dependency never fails doctor.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Hoisted mock functions (available inside the hoisted vi.mock factories) ──────────
const h = vi.hoisted(() => ({
  getCurrentCliVersionMock: vi.fn(),
  isCodemieConnectInstallMock: vi.fn(),
  readVersionGateCacheMock: vi.fn(),
}));

// getCurrentCliVersion and the marker drive the check's branches.
vi.mock('@/utils/cli-updater.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/cli-updater.js')>();
  return {
    ...actual,
    getCurrentCliVersion: h.getCurrentCliVersionMock,
    isCodemieConnectInstall: h.isCodemieConnectInstallMock,
  };
});

// The cache written by the version-gate proxy plugin is the only floor source.
vi.mock('@/utils/version-gate-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/version-gate-cache.js')>();
  return { ...actual, readVersionGateCache: h.readVersionGateCacheMock };
});

import { CliVersionGateCheck } from '../CliVersionGateCheck.js';

describe('CliVersionGateCheck', () => {
  let check: CliVersionGateCheck;

  beforeEach(() => {
    vi.clearAllMocks();
    check = new CliVersionGateCheck();
    h.getCurrentCliVersionMock.mockResolvedValue('0.17.7');
    h.readVersionGateCacheMock.mockResolvedValue(null);
    h.isCodemieConnectInstallMock.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes when the CLI meets the cached floor', async () => {
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: '0.17.2',
      install: 'standalone',
      seenAt: new Date().toISOString(),
    });

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('ok');
    expect(result.details[0].message).toContain('0.17.2');
  });

  it('fails below the cached floor on a Connect-managed install, pointing at the app', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue('0.16.8');
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: '0.17.2',
      install: 'connect-managed',
      seenAt: new Date().toISOString(),
    });
    h.isCodemieConnectInstallMock.mockResolvedValue(true);

    const result = await check.run();

    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].message).toContain('0.17.2');
    expect(result.details[0].message).toContain('0.16.8');
    expect(result.details[0].message).toContain('426');
    expect(result.details[0].hint).toContain('CodeMie Connect app');
    expect(result.details[0].hint).not.toContain('npm install');
  });

  it('fails below the cached floor on a standalone install, pointing at npm and self-update', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue('0.16.8');
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: '0.17.2',
      install: 'standalone',
      seenAt: new Date().toISOString(),
    });
    h.isCodemieConnectInstallMock.mockResolvedValue(false);

    const result = await check.run();

    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].hint).toContain('npm install -g @codemieai/code');
    expect(result.details[0].hint).toContain('codemie self-update');
  });

  it('fails when the cached floor is above the running CLI', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue('0.17.3');
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: '0.17.5',
      install: 'standalone',
      seenAt: new Date().toISOString(),
    });

    const result = await check.run();

    expect(result.success).toBe(false);
    expect(result.details[0].message).toContain('0.17.5');
  });

  it('passes with info when the cached floor is unusable', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue('0.16.8');
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: 'not-a-version',
      install: 'standalone',
      seenAt: new Date().toISOString(),
    });

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('info');
  });

  it('passes with info when the cache is missing (no floor to compare against)', async () => {
    h.readVersionGateCacheMock.mockResolvedValue(null);

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('info');
  });

  it('passes with info when the CLI version is unreadable', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue(null);

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('info');
  });

  it('passes with info when a dependency throws', async () => {
    h.getCurrentCliVersionMock.mockRejectedValue(new Error('boom'));

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('info');
  });

  it('passes when the CLI equals the floor (the floor is inclusive)', async () => {
    h.getCurrentCliVersionMock.mockResolvedValue('0.17.2');
    h.readVersionGateCacheMock.mockResolvedValue({
      requiredVersion: '0.17.2',
      install: 'connect-managed',
      seenAt: new Date().toISOString(),
    });

    const result = await check.run();

    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('ok');
  });
});