/**
 * `codemie update` of a retired agent updates the agent its launcher runs instead, and an agent
 * with its own updater (agy) is pointed at it rather than updated through CodeMie. Updating every
 * agent skips a retired one.
 *
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAgentMock = vi.fn();
const getManageableAgentsMock = vi.fn();

vi.mock('../../../agents/registry.js', () => ({
  AgentRegistry: {
    getAgent: getAgentMock,
    getManageableAgents: getManageableAgentsMock,
  },
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), error: vi.fn() },
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({ start: vi.fn(() => ({ succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn(), stop: vi.fn() })) })),
}));

function adapter(name: string, displayName: string, metadata: object) {
  return {
    name,
    displayName,
    metadata: { name, ...metadata },
    isInstalled: vi.fn().mockResolvedValue(true),
    getVersion: vi.fn().mockResolvedValue('1.5.24'),
  };
}

describe('update a retired agent', () => {
  const agy = adapter('agy', 'Antigravity CLI', { npmPackage: null, upgradeCommand: 'agy update' });
  const gemini = adapter('gemini', 'Gemini CLI', {
    npmPackage: '@google/gemini-cli',
    deprecation: { replacedBy: 'agy', removeOn: '2027-06-30' },
  });
  let stderrWrite: ReturnType<typeof vi.spyOn>;
  let consoleLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    getAgentMock.mockImplementation((name: string) => ({ gemini, agy })[name]);
    getManageableAgentsMock.mockReturnValue([gemini, agy]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function update(...args: string[]): Promise<void> {
    const { createUpdateCommand } = await import('../update.js');
    await createUpdateCommand().parseAsync(['node', 'codemie', ...args]);
  }

  it('points at the updater of the agent its launcher runs, and says so', async () => {
    await update('gemini');

    expect(stderrWrite).toHaveBeenCalledWith(
      'Deprecated: codemie update gemini — running codemie update agy instead (removal on 2027-06-30)\n'
    );
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Antigravity CLI updates itself: run agy update'));
    expect(gemini.isInstalled).not.toHaveBeenCalled();
  });

  it('points an agent with its own updater at it, with no notice', async () => {
    await update('agy');

    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Antigravity CLI updates itself: run agy update'));
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it('updating every agent skips the retired one and names the updater of the one it runs', async () => {
    await update();

    expect(gemini.isInstalled).not.toHaveBeenCalled();
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Antigravity CLI updates itself: run agy update'));
    expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('Install an agent with'));
  });
});
