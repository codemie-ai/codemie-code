/**
 * `codemie uninstall` of a retired agent removes that agent, and notes that its launcher runs the
 * agent that replaces it, which stays installed.
 *
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAgentMock = vi.fn();

vi.mock('../../../agents/registry.js', () => ({
  AgentRegistry: {
    getAgent: getAgentMock,
    getAllAgents: vi.fn(() => []),
  },
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), error: vi.fn() },
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({ start: vi.fn(() => ({ succeed: vi.fn(), fail: vi.fn() })) })),
}));

function adapter(name: string, displayName: string, metadata: object = {}) {
  return {
    name,
    displayName,
    metadata,
    isInstalled: vi.fn().mockResolvedValue(true),
    uninstall: vi.fn().mockResolvedValue(undefined),
  };
}

describe('uninstall a retired agent', () => {
  const agy = adapter('agy', 'Antigravity CLI');
  const gemini = adapter('gemini', 'Gemini CLI', { deprecation: { replacedBy: 'agy', removeOn: '2027-06-30' } });
  let stderrWrite: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    getAgentMock.mockImplementation((name: string) => ({ gemini, agy })[name]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function uninstall(name: string): Promise<void> {
    const { createUninstallCommand } = await import('../uninstall.js');
    await createUninstallCommand().parseAsync(['node', 'codemie', name]);
  }

  it('removes the retired agent and keeps the one its launcher runs', async () => {
    await uninstall('gemini');

    expect(gemini.uninstall).toHaveBeenCalledOnce();
    expect(agy.uninstall).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledWith(
      'Note: codemie-gemini runs Antigravity CLI, which stays installed; remove it with codemie uninstall agy\n'
    );
  });

  it('adds no note for an agent that is not retired', async () => {
    await uninstall('agy');

    expect(agy.uninstall).toHaveBeenCalledOnce();
    expect(stderrWrite).not.toHaveBeenCalled();
  });
});
