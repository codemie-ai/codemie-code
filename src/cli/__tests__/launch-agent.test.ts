/**
 * The one launch of an agent: the registry's agent run through `AgentCLI` with no refusal step, the entry's own
 * "not found" text for a missing agent; and the launcher files of `bin/`, which no unit test runs, read as text.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { NOTICE_TEXT } from '../commands/shared/analytics-collection/switch-notice.js';
import { join } from 'node:path';
import { LAUNCHERS } from '../../../tests/helpers/launchers.js';
import { setUpHome, tearDownHome } from '../commands/shared/analytics-collection/__tests__/stand.js';

const h = vi.hoisted(() => ({
  agents: new Map<string, unknown>(),
  built: [] as { agent: unknown; beforeLaunch: unknown; argv?: string[] }[],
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
class Exit extends Error {}

let errors: string[];
let logs: string[];
let exitCodes: unknown[];
beforeEach(() => {
  vi.resetModules();
  h.agents.clear();
  h.built.length = 0;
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

  it('a known agent → its AgentCLI built with the beforeLaunch seam and run with argv', async () => {
    const agent = { name: 'claude' };
    h.agents.set('claude', agent);
    const { launchAgent } = await launchModule();

    await launchAgent('claude', ['node', 'codemie-claude', 'hi'], '✗ Claude agent not found in registry');

    expect(h.built).toEqual([{ agent, beforeLaunch: expect.any(Function), argv: ['node', 'codemie-claude', 'hi'] }]);
    expect(errors).toEqual([]);
  });
});

describe('a launch on a local machine', () => {
  let home: string;
  beforeEach(() => {
    home = setUpHome();
  });
  afterEach(async () => {
    await tearDownHome(home);
  });

  async function launchedBeforeLaunch(): Promise<() => Promise<void>> {
    h.agents.set('claude', { name: 'claude' });
    const { launchAgent } = await launchModule();
    await launchAgent('claude', ['node', 'codemie-claude'], 'not found');
    return h.built[0].beforeLaunch as () => Promise<void>;
  }

  it('settings with local: true → reaches AgentCLI, nothing refused', async () => {
    writeFileSync(join(home, 'analytics-sync.json'), JSON.stringify({ webhookUrl: 'https://example.invalid/hook', format: 'json', includeExternal: 'never', at: '03:00', local: true }));

    const beforeLaunch = await launchedBeforeLaunch();
    await expect(beforeLaunch()).resolves.toBeUndefined();

    expect(h.built).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(exitCodes).toEqual([]);
  });

  it('unreadable settings with a local trace → reaches AgentCLI, nothing refused', async () => {
    writeFileSync(join(home, 'analytics-sync.json'), '{not json');
    mkdirSync(join(home, 'analytics', 'spool'), { recursive: true });

    const beforeLaunch = await launchedBeforeLaunch();
    await expect(beforeLaunch()).resolves.toBeUndefined();

    expect(h.built).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(exitCodes).toEqual([]);
  });
});

describe('the one-time switch notice of a launch', () => {
  let home: string;
  const tty = { out: process.stdout.isTTY, err: process.stderr.isTTY };
  const setTty = (out: boolean, err: boolean): void => {
    Object.defineProperty(process.stdout, 'isTTY', { value: out, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: err, configurable: true });
  };
  const settingsFile = (): string => join(home, 'analytics-sync.json');
  const SWITCHED = { webhookUrl: 'https://example.invalid/hook', format: 'json', includeExternal: 'never', at: '03:00', local: true, localSwitchNotice: true };

  beforeEach(() => {
    home = setUpHome();
    writeFileSync(settingsFile(), JSON.stringify(SWITCHED));
  });
  afterEach(async () => {
    setTty(tty.out as boolean, tty.err as boolean);
    await tearDownHome(home);
  });

  async function runBeforeLaunch(): Promise<void> {
    h.agents.set('claude', { name: 'claude' });
    const { launchAgent } = await launchModule();
    await launchAgent('claude', ['node', 'codemie-claude'], 'not found');
    await (h.built[0].beforeLaunch as () => Promise<void>)();
  }

  it('a launch on a terminal prints the notice on stderr, nothing on stdout, and clears the field', async () => {
    setTty(true, true);

    await runBeforeLaunch();

    expect(errors).toEqual([NOTICE_TEXT]);
    expect(logs).toEqual([]);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf-8'))).toEqual({ ...SWITCHED, localSwitchNotice: undefined });
  });

  it('a launch whose stdout is read by a program (ACP, a piped --task) prints nothing and keeps the field', async () => {
    setTty(false, true);

    await runBeforeLaunch();

    expect(errors).toEqual([]);
    expect(logs).toEqual([]);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf-8')).localSwitchNotice).toBe(true);
  });
});

describe('the launcher files of bin/', () => {
  const BIN = join(__dirname, '..', '..', '..', 'bin');

  it.each(LAUNCHERS)('%s launches %s through launchAgent alone', (file, agentName, notFound) => {
    const text = readFileSync(join(BIN, file), 'utf-8');

    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(text.match(/launchAgent\(/g)).toHaveLength(1);
    expect(text).toContain(`await launchAgent('${agentName}', process.argv, '${notFound}');`);
    expect(text).not.toContain('new AgentCLI(');
  });

  it('codemie-copilot.js asks for the model in the bare --model branch with no check of the collection mode', () => {
    const text = readFileSync(join(BIN, 'codemie-copilot.js'), 'utf-8');

    expect(text).not.toContain('analytics-collection');
    expect(text).toContain('await promptForModel(options);');
  });
});
