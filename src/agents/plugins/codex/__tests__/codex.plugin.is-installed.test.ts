import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION_PROBE_OPTIONS } from '../../../../utils/exec.js';

vi.mock('../../../../providers/core/registry.js', () => ({
  ProviderRegistry: {
    registerProvider: vi.fn((template: unknown) => template),
    registerSetupSteps: vi.fn(),
    registerHealthCheck: vi.fn(),
    registerModelProxy: vi.fn(),
    getProvider: vi.fn(),
    getProviderNames: vi.fn(() => []),
  },
}));

vi.mock('../../../../utils/processes.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../utils/processes.js')>(
    '../../../../utils/processes.js'
  );

  return {
    ...actual,
    commandExists: vi.fn(),
    exec: vi.fn(),
  };
});

vi.mock('../../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

describe('CodexPlugin.isInstalled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function setup(): Promise<{
    processes: typeof import('../../../../utils/processes.js');
    plugin: import('../codex.plugin.js').CodexPlugin;
  }> {
    const processes = await import('../../../../utils/processes.js');
    const { CodexPlugin } = await import('../codex.plugin.js');
    return { processes, plugin: new CodexPlugin() };
  }

  it('should report not installed without probing when codex is not on PATH', async () => {
    const { processes, plugin } = await setup();
    vi.mocked(processes.commandExists).mockResolvedValue(false);

    await expect(plugin.isInstalled()).resolves.toBe(false);
    expect(processes.exec).not.toHaveBeenCalled();
  });

  it('should report installed when codex --version exits 0', async () => {
    const { processes, plugin } = await setup();
    vi.mocked(processes.commandExists).mockResolvedValue(true);
    vi.mocked(processes.exec).mockResolvedValue({ code: 0, stdout: 'codex-cli 0.175.0', stderr: '' });

    await expect(plugin.isInstalled()).resolves.toBe(true);
    expect(processes.exec).toHaveBeenCalledWith('codex', ['--version'], VERSION_PROBE_OPTIONS);
  });

  it('should report not installed when the wrapper is on PATH but its native binary is missing', async () => {
    const { processes, plugin } = await setup();
    vi.mocked(processes.commandExists).mockResolvedValue(true);
    vi.mocked(processes.exec).mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'Error: spawn /opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex ENOENT',
    });

    await expect(plugin.isInstalled()).resolves.toBe(false);
  });

  it('should keep reporting installed when the probe is inconclusive (timeout)', async () => {
    const { processes, plugin } = await setup();
    vi.mocked(processes.commandExists).mockResolvedValue(true);
    vi.mocked(processes.exec).mockRejectedValue(new Error('Command timed out after 5000ms'));

    await expect(plugin.isInstalled()).resolves.toBe(true);
  });
});
