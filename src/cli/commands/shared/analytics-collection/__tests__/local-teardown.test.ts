import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

let home: string;
const codemie = (...parts: string[]): string => join(home, '.codemie', ...parts);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-teardown-'));
  vi.stubEnv('CODEMIE_HOME', codemie());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  vi.stubEnv('APPDATA', join(home, 'appdata'));
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  mkdirSync(codemie('analytics', 'spool'), { recursive: true });
  mkdirSync(codemie('analytics', 'excluded'), { recursive: true });
  mkdirSync(codemie('analytics', 'sessions'), { recursive: true });
  writeFileSync(codemie('analytics', 'spool', 's1.hooks.ndjson'), '{}\n');
  writeFileSync(codemie('analytics', 'excluded', 's2'), '');
  writeFileSync(codemie('analytics', 'sessions', 's0.hooks.jsonl'), '{}\n');
  vi.resetModules();
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the teardown of sync uninstall', () => {
  it('a project record with a local spool and exclusion marks: both removed; the record, the connection record and the folder stay', async () => {
    const record = JSON.stringify({ version: 1, project: 'P', environmentUrl: 'https://e', owner: 'o@example.com', loginUrl: 'https://e', savedAt: 1 });
    writeFileSync(codemie('background-destination.json'), record);
    writeFileSync(codemie('proxy-connection.json'), JSON.stringify({ version: 1, profile: 'work', updatedAt: 'x' }));
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

    expect(removeInstall).toHaveBeenCalledTimes(1);
    expect(existsSync(codemie('analytics', 'spool'))).toBe(false);
    expect(existsSync(codemie('analytics', 'excluded'))).toBe(false);
    expect(readFileSync(codemie('background-destination.json'), 'utf-8')).toBe(record);
    expect(existsSync(codemie('proxy-connection.json'))).toBe(true);
    expect(existsSync(codemie('analytics', 'sessions', 's0.hooks.jsonl'))).toBe(true);
  });

  it('the local folder: the clients cleared, the record and the connection record beside it removed, the folder kept', async () => {
    const { writeLocalFolderDestination } = await import('../stored-destination.js');
    await writeLocalFolderDestination();
    writeFileSync(codemie('proxy-connection.json'), JSON.stringify({ version: 1, profile: '', updatedAt: 'x' }));
    writeFileSync(codemie('proxy-daemon-start-failure.json'), JSON.stringify({ at: '2026-12-11T10:00:00.000Z', reason: 'r', log: 'l' }));
    mkdirSync(codemie('logs'), { recursive: true });
    writeFileSync(codemie('logs', 'proxy-daemon-start.log'), '[proxy-daemon] Invalid --port value: abc\n');
    const hookFile = join(home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json');
    mkdirSync(join(home, '.copilot', 'hooks'), { recursive: true });
    writeFileSync(hookFile, '{"version":1,"hooks":{}}\n');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

    expect(removeInstall).toHaveBeenCalledTimes(1);
    expect(existsSync(hookFile)).toBe(false);
    expect(existsSync(codemie('background-destination.json'))).toBe(false);
    expect(existsSync(codemie('proxy-connection.json'))).toBe(false);
    expect(existsSync(codemie('analytics', 'spool'))).toBe(false);
    expect(existsSync(codemie('proxy-daemon-start-failure.json'))).toBe(false);
    expect(existsSync(codemie('logs', 'proxy-daemon-start.log'))).toBe(false);
    expect(existsSync(codemie('analytics', 'sessions', 's0.hooks.jsonl'))).toBe(true);
  });

  it('the local folder with a start log that cannot be removed: the teardown completes and the warning is logged', async () => {
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        rm: async (...args: Parameters<typeof actual.rm>) => {
          if (String(args[0]).endsWith('proxy-daemon-start.log')) {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
          return actual.rm(...args);
        },
      };
    });
    try {
      const { writeLocalFolderDestination } = await import('../stored-destination.js');
      await writeLocalFolderDestination();
      mkdirSync(codemie('logs'), { recursive: true });
      writeFileSync(codemie('logs', 'proxy-daemon-start.log'), '[proxy-daemon] Invalid --port value: abc\n');
      const { logger } = await import('@/utils/logger.js');
      const warn = vi.spyOn(logger, 'warn');
      const { uninstallTeardown } = await import('../local.js');
      const removeInstall = vi.fn(async () => {});

      expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

      expect(existsSync(codemie('background-destination.json'))).toBe(false);
      expect(existsSync(codemie('analytics', 'spool'))).toBe(false);
      expect(warn).toHaveBeenCalledWith('[proxy-daemon] the start log was not removed', expect.objectContaining({ err: 'EACCES: permission denied' }));
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('the local folder with a failed-start record that cannot be removed: the teardown completes and the warning is logged', async () => {
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        rm: async (...args: Parameters<typeof actual.rm>) => {
          if (String(args[0]).endsWith('proxy-daemon-start-failure.json')) {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          }
          return actual.rm(...args);
        },
      };
    });
    try {
      const { writeLocalFolderDestination } = await import('../stored-destination.js');
      await writeLocalFolderDestination();
      writeFileSync(codemie('proxy-daemon-start-failure.json'), JSON.stringify({ at: '2026-12-11T10:00:00.000Z', reason: 'r', log: 'l' }));
      const { logger } = await import('@/utils/logger.js');
      const warn = vi.spyOn(logger, 'warn');
      const { uninstallTeardown } = await import('../local.js');
      const removeInstall = vi.fn(async () => {});

      expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

      expect(existsSync(codemie('background-destination.json'))).toBe(false);
      expect(existsSync(codemie('analytics', 'spool'))).toBe(false);
      expect(warn).toHaveBeenCalledWith('[proxy-daemon] the failed-start record was not removed', expect.objectContaining({ err: 'EPERM: operation not permitted' }));
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('the local folder with Claude Code settings that do not parse: stopped before anything is removed', async () => {
    const { writeLocalFolderDestination } = await import('../stored-destination.js');
    await writeLocalFolderDestination();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    await expect((await uninstallTeardown())(removeInstall)).rejects.toThrow('is not valid JSON');

    expect(removeInstall).not.toHaveBeenCalled();
    expect(existsSync(codemie('background-destination.json'))).toBe(true);
    expect(existsSync(codemie('analytics', 'spool'))).toBe(true);
  });

  describe('the local folder with every client set up', () => {
    const CLAUDE_SETTINGS = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp' }] }] },
    }, null, 2);
    const cliHookFile = (): string => join(home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json');

    /** Claude Code's hooks, the Copilot CLI and Copilot Chat hook files, and VS Code's `settings.json` as `vsCode`. */
    async function arrangeClients(vsCode: string): Promise<{ vsCodeSettings: string; chatHookFile: string }> {
      const { writeLocalFolderDestination } = await import('../stored-destination.js');
      const { getCopilotChatHookFilePath, getVsCodeChatSettingsPath } = await import('@/cli/commands/proxy/connectors/copilot-chat-otlp.js');
      await writeLocalFolderDestination();
      writeFileSync(codemie('proxy-connection.json'), JSON.stringify({ version: 1, profile: '', updatedAt: 'x' }));
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), CLAUDE_SETTINGS);
      mkdirSync(dirname(cliHookFile()), { recursive: true });
      writeFileSync(cliHookFile(), '{"version":1,"hooks":{}}\n');
      const chatHookFile = getCopilotChatHookFilePath();
      mkdirSync(dirname(chatHookFile), { recursive: true });
      writeFileSync(chatHookFile, '{"hooks":{}}\n');
      const vsCodeSettings = getVsCodeChatSettingsPath();
      mkdirSync(dirname(vsCodeSettings), { recursive: true });
      writeFileSync(vsCodeSettings, vsCode);
      return { vsCodeSettings, chatHookFile };
    }

    it('VS Code\'s settings that do not parse: stopped before any client or record is removed', async () => {
      await arrangeClients('{ not json');
      const { uninstallTeardown } = await import('../local.js');
      const removeInstall = vi.fn(async () => {});

      await expect((await uninstallTeardown())(removeInstall)).rejects.toThrow('VS Code settings at');

      expect(removeInstall).not.toHaveBeenCalled();
      expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf-8')).toBe(CLAUDE_SETTINGS);
      expect(existsSync(cliHookFile())).toBe(true);
      expect(existsSync(codemie('background-destination.json'))).toBe(true);
      expect(existsSync(codemie('proxy-connection.json'))).toBe(true);
    });

    it('a second run once VS Code\'s settings are mended: every client cleared, the records removed', async () => {
      const { vsCodeSettings, chatHookFile } = await arrangeClients('{ not json');
      const { uninstallTeardown } = await import('../local.js');
      const removeInstall = vi.fn(async () => {});
      await expect((await uninstallTeardown())(removeInstall)).rejects.toThrow('VS Code settings at');
      const { getCopilotChatHookFileLocationKey } = await import('@/cli/commands/proxy/connectors/copilot-chat-otlp.js');
      writeFileSync(vsCodeSettings, JSON.stringify({ 'chat.hookFilesLocations': { [getCopilotChatHookFileLocationKey()]: true } }));

      expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

      expect(removeInstall).toHaveBeenCalledTimes(1);
      const { hasClaudeCodeOtlpHooks } = await import('@/cli/commands/proxy/connectors/claude-code-otlp.js');
      expect(await hasClaudeCodeOtlpHooks()).toBe(false);
      expect(existsSync(cliHookFile())).toBe(false);
      expect(existsSync(chatHookFile)).toBe(false);
      expect(existsSync(codemie('background-destination.json'))).toBe(false);
      expect(existsSync(codemie('proxy-connection.json'))).toBe(false);
    });
  });

  it('the local folder, a Copilot CLI hook file and a corrupt Copilot connector config: stopped before anything is removed', async () => {
    const { writeLocalFolderDestination } = await import('../stored-destination.js');
    const { getCopilotConnectorsConfigPath } = await import('@/agents/core/copilot-connector-scope.js');
    await writeLocalFolderDestination();
    const hookFile = join(home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json');
    mkdirSync(dirname(hookFile), { recursive: true });
    writeFileSync(hookFile, '{"version":1,"hooks":{}}\n');
    mkdirSync(dirname(getCopilotConnectorsConfigPath()), { recursive: true });
    writeFileSync(getCopilotConnectorsConfigPath(), '{ not json');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    await expect((await uninstallTeardown())(removeInstall)).rejects.toThrow('Copilot connector config is corrupt');

    expect(existsSync(hookFile)).toBe(true);
    expect(removeInstall).not.toHaveBeenCalled();
  });

  it('no local folder and Claude Code settings that do not parse: uninstalled as today', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    await (await uninstallTeardown())(removeInstall);

    expect(removeInstall).toHaveBeenCalledTimes(1);
  });
});

describe('sync uninstall of the local folder on Windows over a local daemon whose /health gives no answer', () => {
  const hostPlatform = process.platform;
  let standIn: ChildProcess;

  beforeEach(() => {
    // A live process holds the state's pid; the request to its port gets no answer within the deadline.
    standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(codemie('proxy-daemon.json'), JSON.stringify({
      pid: standIn.pid, port: 47131, url: 'http://127.0.0.1:47131', profile: '', gatewayKey: 'codemie-proxy', mode: 'local',
      startedAt: new Date().toISOString(),
    }));
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }));
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: hostPlatform });
    vi.unstubAllGlobals();
    standIn.kill('SIGKILL');
  });

  it('fails half-done: the clients cleared, the job, the record, the state and the local spool kept; a run after the process ends completes', async () => {
    const { writeLocalFolderDestination } = await import('../stored-destination.js');
    await writeLocalFolderDestination();
    const hookFile = join(home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json');
    mkdirSync(dirname(hookFile), { recursive: true });
    writeFileSync(hookFile, '{"version":1,"hooks":{}}\n');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    await expect((await uninstallTeardown())(removeInstall)).rejects.toThrow(
      `Tool proxy-daemon failed: the process at pid ${standIn.pid} could not be confirmed as the proxy daemon (no answer on port 47131 within 5 s), ` +
        'so it was not stopped; if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
    );

    expect(existsSync(hookFile)).toBe(false);
    expect(removeInstall).not.toHaveBeenCalled();
    expect(existsSync(codemie('background-destination.json'))).toBe(true);
    expect(existsSync(codemie('proxy-daemon.json'))).toBe(true);
    expect(existsSync(codemie('analytics', 'spool', 's1.hooks.ndjson'))).toBe(true);

    standIn.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      if (standIn.exitCode !== null || standIn.signalCode !== null) resolve();
      else standIn.once('exit', () => resolve());
    });

    expect(await (await uninstallTeardown())(removeInstall)).toBe(true);

    expect(removeInstall).toHaveBeenCalledTimes(1);
    expect(existsSync(codemie('background-destination.json'))).toBe(false);
    expect(existsSync(codemie('proxy-daemon.json'))).toBe(false);
    expect(existsSync(codemie('analytics', 'spool'))).toBe(false);
  });
});
