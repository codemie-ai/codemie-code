import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopilotCliPluginMetadata } from '../copilot-cli.plugin.js';
import { CLI_HOOK_EVENT_NAMES } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { CLI_HOOK_TIMEOUT_SECONDS } from '@/cli/commands/proxy/connectors/copilot-cli-otlp.js';
import type { AgentConfig } from '@/agents/core/types.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const CONNECTOR_HOOK = join('hooks', 'codemie-copilot-cli-hooks.json');
const LAUNCHER_HOOK = join('hooks', 'codemie-copilot-launcher-hooks.json');
const saved = { home: process.env.HOME, profile: process.env.USERPROFILE };

let home: string;
let defaultHome: string;

beforeEach(() => {
  // The default home is stubbed to a temp dir: the real ~/.copilot is never touched.
  home = mkdtempSync(join(tmpdir(), 'cop-session-hooks-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  defaultHome = join(home, '.copilot');
});

afterEach(() => {
  if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
  if (saved.profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.profile;
  rmSync(home, { recursive: true, force: true });
});

const adapter = {
  ensureDirectory: async (dir: string): Promise<void> => {
    mkdirSync(dir, { recursive: true });
  },
  resolveDataPath: (): string => defaultHome,
};

const SESSION_PROXY_ENV = {
  CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:47003',
  CODEMIE_SESSION_ANALYTICS_KEY: 'test-key',
};

async function beforeRun(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const config = { provider: 'ai-run-sso' } as AgentConfig;
  const launchEnv = { CODEMIE_BASE_URL: 'https://codemie.example/api', CODEMIE_MODEL: 'gpt-5.4', ...env };
  return CopilotCliPluginMetadata.lifecycle!.beforeRun!.call(adapter, launchEnv, config) as Promise<NodeJS.ProcessEnv>;
}

type HookEntry = { exec: string; args: string[]; timeoutSec: number };

function expectLauncherFile(copilotHome: string): void {
  const raw = readFileSync(join(copilotHome, LAUNCHER_HOOK), 'utf-8');
  expect(raw).not.toContain('test-key');
  const parsed = JSON.parse(raw) as { version: number; hooks: Record<string, HookEntry[]> };
  expect(parsed.version).toBe(1);
  expect(Object.keys(parsed.hooks).sort()).toEqual([...CLI_HOOK_EVENT_NAMES].sort());
  for (const eventName of CLI_HOOK_EVENT_NAMES) {
    const [entry] = parsed.hooks[eventName];
    expect(entry.args.slice(1)).toEqual(['hook', '--agent', 'copilot-cli-otlp', '--event', eventName, '--source', 'plugin']);
    expect(entry.timeoutSec).toBe(CLI_HOOK_TIMEOUT_SECONDS);
  }
}

describe('copilot-cli launcher session hook file', () => {
  it('SSO launch writes the hook file into the managed home with and without the connector\'s file', async () => {
    // Without the connector's file, in an explicit COPILOT_HOME.
    const override = join(home, 'custom-copilot');
    await beforeRun({ ...SESSION_PROXY_ENV, COPILOT_HOME: override });
    expectLauncherFile(override);

    // With the connector's file, in the default home: the connector's file is left as it is.
    mkdirSync(join(defaultHome, 'hooks'), { recursive: true });
    writeFileSync(join(defaultHome, CONNECTOR_HOOK), '{"connector":true}');
    const env = await beforeRun({ ...SESSION_PROXY_ENV });
    expect(env.COPILOT_HOME).toBe(defaultHome);
    expectLauncherFile(defaultHome);
    expect(readFileSync(join(defaultHome, CONNECTOR_HOOK), 'utf-8')).toBe('{"connector":true}');
    expect(readdirSync(join(defaultHome, 'hooks')).sort()).toEqual(
      ['codemie-copilot-cli-hooks.json', 'codemie-copilot-launcher-hooks.json']
    );
  });

  it('leaves an up-to-date launcher hook file untouched', async () => {
    await beforeRun({ ...SESSION_PROXY_ENV });
    const before = statSync(join(defaultHome, LAUNCHER_HOOK)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await beforeRun({ ...SESSION_PROXY_ENV });
    expect(statSync(join(defaultHome, LAUNCHER_HOOK)).mtimeMs).toBe(before);
  });

  it('writes no launcher hook file without the session-proxy env', async () => {
    const env = await beforeRun({});
    expect(existsSync(join(defaultHome, LAUNCHER_HOOK))).toBe(false);
    expect(env.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();
  });

  it('confirms the marked entry in the launch env once the hook file is in place (CR-016)', async () => {
    const env = await beforeRun({ ...SESSION_PROXY_ENV });
    expect(env.CODEMIE_SESSION_ANALYTICS_HOOKS).toBe('copilot-cli-otlp');
  });

  it('a failed hook-file write leaves the marker unset and logs no raw error text (CR-015, CR-016)', async () => {
    const { syncLauncherHookFile } = await import('../copilot-cli.plugin.js');
    const { logger } = await import('@/utils/logger.js');
    vi.mocked(logger.warn).mockClear();
    // `hooks` is a file: the launcher's hook file cannot be created under it.
    const broken = join(home, 'broken-copilot');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'hooks'), 'not a directory');
    const env: NodeJS.ProcessEnv = { ...SESSION_PROXY_ENV };

    await syncLauncherHookFile(broken, env);

    expect(env.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();
    const [message] = vi.mocked(logger.warn).mock.calls[0];
    expect(message).toBe('[copilot-cli] could not write the launcher hook file into COPILOT_HOME');
    expect(String(message)).not.toContain(broken);
  });
});
