import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { spinner, mockAgent } = vi.hoisted(() => {
  const spinner = {
    start: vi.fn(),
    succeed: vi.fn(),
    fail: vi.fn(),
    stop: vi.fn(),
  };
  spinner.start.mockReturnValue(spinner);
  return {
    spinner,
    mockAgent: {
      name: 'opencode',
      displayName: 'OpenCode',
      metadata: {},
      isInstalled: vi.fn(),
      uninstall: vi.fn(),
    },
  };
});

vi.mock('ora', () => ({ default: vi.fn(() => spinner) }));
vi.mock('@/agents/registry.js', () => ({
  AgentRegistry: {
    getAgent: vi.fn(() => mockAgent),
    getInstalledAgents: vi.fn(async () => []),
    getManageableAgents: vi.fn(() => []),
  },
}));
vi.mock('@/agents/plugins/claude/statusline-installer.js', () => ({
  STATUSLINE_NAME: 'statusline',
  STATUSLINE_DISPLAY_NAME: 'Statusline',
  uninstallStatusline: vi.fn(),
  isStatuslineInstalled: vi.fn(async () => false),
}));

import { createUninstallCommand } from '../uninstall.js';

async function run(): Promise<void> {
  await createUninstallCommand().parseAsync(['opencode'], { from: 'user' });
}

describe('uninstall command (agent branch)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    spinner.start.mockReturnValue(spinner);
    mockAgent.isInstalled.mockResolvedValue(true);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const printed = (): string => logSpy.mock.calls.map(c => c.join(' ')).join('\n');

  it('AC2: removed:true -> succeed called once', async () => {
    mockAgent.uninstall.mockResolvedValue({ removed: true, foreign: [] });
    await run();
    expect(spinner.succeed).toHaveBeenCalledTimes(1);
    expect(spinner.succeed).toHaveBeenCalledWith('OpenCode uninstalled successfully');
  });

  it('void result (override) -> succeed called', async () => {
    mockAgent.uninstall.mockResolvedValue(undefined);
    await run();
    expect(spinner.succeed).toHaveBeenCalledTimes(1);
  });

  it('AC4: removed:false -> succeed never called, not-installed notice', async () => {
    mockAgent.uninstall.mockResolvedValue({ removed: false, foreign: [] });
    await run();
    expect(spinner.succeed).not.toHaveBeenCalled();
    expect(spinner.stop).toHaveBeenCalled();
    expect(printed()).toContain('OpenCode is not installed in the CodeMie prefix');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('AC10: removed:false + foreign -> message has the path, no success, no exit', async () => {
    mockAgent.uninstall.mockResolvedValue({ removed: false, foreign: ['/opt/homebrew/bin/opencode'] });
    await run();
    expect(spinner.succeed).not.toHaveBeenCalled();
    expect(printed()).toContain('/opt/homebrew/bin/opencode');
    expect(printed()).toContain('found a foreign one');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('AC9: uninstall rejects -> spinner.fail, error printed, exit 1', async () => {
    mockAgent.uninstall.mockRejectedValue(new Error('still present: /p/x'));
    await run();
    expect(spinner.fail).toHaveBeenCalled();
    expect(errSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain('still present: /p/x');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
