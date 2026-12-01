/**
 * The one launch of an agent: the registry's agent run through `AgentCLI` with the refusal step, the entry's own
 * "not found" text for a missing agent; and the launcher files of `bin/`, which no unit test runs, read as text.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  agents: new Map<string, unknown>(),
  built: [] as { agent: unknown; beforeLaunch: unknown; argv?: string[] }[],
  guardLoaded: false,
  refused: [] as string[],
}));

vi.mock('../../agents/registry.js', () => ({
  AgentRegistry: { getAgent: (name: string) => h.agents.get(name) },
}));
vi.mock('../../agents/core/AgentCLI.js', () => ({
  AgentCLI: class {
    private readonly entry: { agent: unknown; beforeLaunch: unknown; argv?: string[] };
    constructor(agent: unknown, beforeLaunch: unknown) {
      this.entry = { agent, beforeLaunch };
      h.built.push(this.entry);
    }
    async run(argv: string[]): Promise<void> {
      this.entry.argv = argv;
    }
  },
}));
const GUARD_MODULE = '../commands/shared/analytics-collection/guard.js';
const guardModuleMock = (): { exitIfRefused: (name: string) => Promise<void> } => {
  h.guardLoaded = true;
  return {
    exitIfRefused: async (name: string) => {
      h.refused.push(name);
    },
  };
};
vi.mock('../commands/shared/analytics-collection/guard.js', () => guardModuleMock());

class Exit extends Error {}

let errors: string[];
let logs: string[];
let exitCodes: unknown[];
beforeEach(() => {
  vi.resetModules();
  h.agents.clear();
  h.built.length = 0;
  h.guardLoaded = false;
  h.refused.length = 0;
  errors = [];
  logs = [];
  exitCodes = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCodes.push(code);
    throw new Exit(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function launchModule() {
  return import('../launch-agent.js');
}

describe('launchAgent', () => {
  it('an agent the registry does not hold → the given text on stderr, exit 1', async () => {
    const { launchAgent } = await launchModule();

    await expect(launchAgent('ghost', ['node', 'x'], '✗ Ghost agent not found in registry')).rejects.toThrow(Exit);

    expect(errors).toEqual(['✗ Ghost agent not found in registry']);
    expect(exitCodes).toEqual([1]);
    expect(h.built).toEqual([]);
  });

  it('a known agent → its AgentCLI built with the refusal step and run with argv', async () => {
    const agent = { name: 'claude' };
    h.agents.set('claude', agent);
    const { launchAgent, refuseLaunchOnLocalMachine } = await launchModule();

    await launchAgent('claude', ['node', 'codemie-claude', 'hi'], '✗ Claude agent not found in registry');

    expect(h.built).toEqual([{ agent, beforeLaunch: refuseLaunchOnLocalMachine, argv: ['node', 'codemie-claude', 'hi'] }]);
    expect(errors).toEqual([]);
  });
});

describe('refuseLaunchOnLocalMachine', () => {
  it('loads the guard only when called, then asks it for a launch', async () => {
    const { launchAgent, refuseLaunchOnLocalMachine } = await launchModule();
    h.agents.set('claude', { name: 'claude' });
    await launchAgent('claude', ['node', 'codemie-claude'], 'not found');
    expect(h.guardLoaded).toBe(false);

    await refuseLaunchOnLocalMachine();

    expect(h.guardLoaded).toBe(true);
    expect(h.refused).toEqual(['launch']);
  });

  it('a guard module that cannot be loaded → returns, nothing printed, the launch goes on', async () => {
    // A mock registered anew is the one way to make the module's next load throw: a factory's answer is kept.
    vi.doMock(GUARD_MODULE, () => {
      throw new Error('guard module broken');
    });
    try {
      const { refuseLaunchOnLocalMachine } = await launchModule();
      await expect(refuseLaunchOnLocalMachine()).resolves.toBeUndefined();
    } finally {
      vi.doMock(GUARD_MODULE, guardModuleMock);
    }

    expect(h.refused).toEqual([]);
    expect(errors).toEqual([]);
    expect(logs).toEqual([]);
    expect(exitCodes).toEqual([]);
  });
});

describe('the launcher files of bin/', () => {
  const BIN = join(__dirname, '..', '..', '..', 'bin');
  const LAUNCHERS = [
    ['agent-executor.js', 'codemie-code', '✗ CodeMie Native agent not found in registry'],
    ['codemie-claude.js', 'claude', '✗ Claude agent not found in registry'],
    ['codemie-claude-acp.js', 'claude-acp', '✗ Claude ACP agent not found in registry'],
    ['codemie-codex.js', 'codex', '✗ Codex agent not found in registry'],
    ['codemie-codex-acp.js', 'codex-acp', '✗ Codex ACP agent not found in registry'],
    ['codemie-copilot.js', 'copilot-cli', '✗ GitHub Copilot CLI agent not found in registry'],
    ['codemie-gemini.js', 'gemini', '✗ Gemini agent not found in registry'],
    ['codemie-gemini-acp.js', 'gemini-acp', '✗ Gemini CLI ACP agent not found in registry'],
    ['codemie-kimi.js', 'kimi', '✗ Kimi agent not found in registry'],
    ['codemie-kimi-acp.js', 'kimi-acp', '✗ Kimi ACP agent not found in registry'],
    ['codemie-opencode.js', 'opencode', '✗ OpenCode agent not found in registry'],
    ['codemie-opencode-acp.js', 'opencode-acp', '✗ OpenCode ACP agent not found in registry'],
    ['codemie-openwiki.js', 'openwiki', '✗ OpenWiki agent not found in registry'],
    ['codemie-pi.js', 'pi', '✗ Pi agent not found in registry'],
  ] as const;

  it.each(LAUNCHERS)('%s launches %s through launchAgent alone', (file, agentName, notFound) => {
    const text = readFileSync(join(BIN, file), 'utf-8');

    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(text.match(/launchAgent\(/g)).toHaveLength(1);
    expect(text).toContain(`await launchAgent('${agentName}', process.argv, '${notFound}');`);
    expect(text).not.toContain('new AgentCLI(');
  });

  it('codemie-copilot.js refuses inside the bare --model branch, before the model prompt', () => {
    const text = readFileSync(join(BIN, 'codemie-copilot.js'), 'utf-8');
    const branch = text.indexOf('if (options.model === true) {');
    const refusal = text.indexOf('await refuseLaunchOnLocalMachine();');
    const prompt = text.indexOf('await promptForModel(options);', branch);

    expect(branch).toBeGreaterThan(-1);
    expect(refusal).toBeGreaterThan(branch);
    expect(refusal).toBeLessThan(prompt);
    expect(text.indexOf('if (options.modelList)')).toBeLessThan(branch);
    expect(text.slice(text.indexOf('if (options.modelList)'), branch)).not.toContain('refuseLaunchOnLocalMachine');
  });
});
