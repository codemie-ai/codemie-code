import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(existsSync(codemie('analytics', 'sessions', 's0.hooks.jsonl'))).toBe(true);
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
