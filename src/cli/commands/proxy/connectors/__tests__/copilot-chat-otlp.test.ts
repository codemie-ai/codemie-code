/**
 * Copilot Chat hooks-only connector tests (temp CODEMIE_HOME / VS Code product dir)
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { getDirname } from '@/utils/paths.js';
import { ConfigurationError } from '@/utils/errors.js';
import { canonicalizePath } from '@/agents/core/project-allowlist.js';
import { getCopilotConnectorsConfigPath, writeCopilotConnectorScope } from '@/agents/core/copilot-connector-scope.js';

const mocks = vi.hoisted(() => ({ productDir: '', projectRoot: '', home: '', failRenameTo: '' }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (mocks.failRenameTo && to.endsWith(mocks.failRenameTo)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return actual.rename(from, to);
    },
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => mocks.home || actual.homedir() };
});

vi.mock('../vscode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../vscode.js')>()),
  getVsCodeProductDir: () => mocks.productDir,
}));

vi.mock('@/utils/project-root.js', () => ({
  resolveProjectRoot: () => mocks.projectRoot,
}));

import {
  getCopilotChatHookFileLocationKey,
  getCopilotChatHookFilePath,
  getVsCodeChatSettingsPath,
  hasCopilotChatOtlpHooks,
  readCopilotChatHookCommand,
  readCopilotChatHookInstall,
  removeCopilotChatOtlpConfig,
  writeCopilotChatOtlpConfig,
} from '../copilot-chat-otlp.js';

const HOOK_LOCATIONS_KEY = 'chat.hookFilesLocations';

describe('copilot-chat-otlp connector', () => {
  let testDir: string;
  let originalCodemieHome: string | undefined;
  let projectA: string;
  let projectB: string;

  async function readSettingsRaw(): Promise<string> {
    return readFile(getVsCodeChatSettingsPath(), 'utf-8');
  }

  async function writeSettingsRaw(content: string): Promise<void> {
    await mkdir(join(mocks.productDir, 'User'), { recursive: true });
    await writeFile(getVsCodeChatSettingsPath(), content, 'utf-8');
  }

  async function readScopeRecord(): Promise<unknown> {
    const file = JSON.parse(await readFile(getCopilotConnectorsConfigPath(), 'utf-8')) as {
      connectors: Record<string, unknown>;
    };
    return file.connectors['copilot-chat-otlp'];
  }

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'codemie-copilot-chat-'));
    originalCodemieHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = join(testDir, 'codemie-home');
    mocks.productDir = join(testDir, 'Code');
    projectA = join(testDir, 'project-a');
    projectB = join(testDir, 'project-b');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    mocks.projectRoot = projectA;
    mocks.failRenameTo = '';
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalCodemieHome === undefined) {
      delete process.env.CODEMIE_HOME;
    } else {
      process.env.CODEMIE_HOME = originalCodemieHome;
    }
    await rm(testDir, { recursive: true, force: true });
  });

  it('reads back the script the written hook file runs, and nothing without a readable file', async () => {
    await expect(readCopilotChatHookInstall()).resolves.toBeNull();

    await writeSettingsRaw('{}');
    await writeCopilotChatOtlpConfig({ scope: 'user' });
    await expect(readCopilotChatHookInstall()).resolves.toBe(
      join(getDirname(import.meta.url), '../../../../../../bin/codemie.js')
    );

    await writeFile(getCopilotChatHookFilePath(), '{ not json');
    await expect(readCopilotChatHookInstall()).resolves.toBeNull();
  });

  it('with no runtime writes the entries of base: the running Node in the command, no env key', async () => {
    await writeSettingsRaw('{}');
    const result = await writeCopilotChatOtlpConfig({ scope: 'user' });

    const cliEntry = join(getDirname(import.meta.url), '../../../../../../bin/codemie.js');
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(cliEntry)} hook --agent copilot-chat-otlp`;
    const hookFile = JSON.parse(await readFile(result.hookFilePath, 'utf-8')) as { hooks: Record<string, unknown[]> };
    for (const entries of Object.values(hookFile.hooks)) {
      expect(entries).toEqual([{ type: 'command', command, timeout: 30 }]);
    }
  });

  it('with a runtime: the command runs its Node and every entry carries its env; the reader answers that Node and the script', async () => {
    await writeSettingsRaw('{}');
    const node = join(testDir, 'node dir', 'node');
    const result = await writeCopilotChatOtlpConfig({ scope: 'user', runtime: { node, env: { CODEMIE_HOME: '/data/codemie' } } });

    const cliEntry = join(getDirname(import.meta.url), '../../../../../../bin/codemie.js');
    const command = `${JSON.stringify(node)} ${JSON.stringify(cliEntry)} hook --agent copilot-chat-otlp`;
    const hookFile = JSON.parse(await readFile(result.hookFilePath, 'utf-8')) as { hooks: Record<string, unknown[]> };
    for (const entries of Object.values(hookFile.hooks)) {
      expect(entries).toEqual([{ type: 'command', command, timeout: 30, env: { CODEMIE_HOME: '/data/codemie' } }]);
    }
    await expect(readCopilotChatHookCommand()).resolves.toEqual({ node, script: cliEntry });
  });

  async function writeHookCommand(command: string): Promise<void> {
    await mkdir(join(process.env.CODEMIE_HOME!, 'hooks'), { recursive: true });
    await writeFile(getCopilotChatHookFilePath(), JSON.stringify({ hooks: { SessionStart: [{ type: 'command', command }] } }));
  }

  it('reads back a Windows script path the writer quoted as a JSON string, its backslashes single again', async () => {
    const script = 'D:\\a\\codemie-code\\bin\\codemie.js';
    await writeHookCommand(`${JSON.stringify('C:\\Program Files\\nodejs\\node.exe')} ${JSON.stringify(script)} hook --agent copilot-chat-otlp`);

    await expect(readCopilotChatHookInstall()).resolves.toBe('D:\\a\\codemie-code\\bin\\codemie.js');
  });

  it('reads back as written a quoted script path that is not the content of a JSON string', async () => {
    await writeHookCommand('"C:\\Program Files\\nodejs\\node.exe" "D:\\a\\x\\bin\\codemie.js" hook --agent copilot-chat-otlp');

    await expect(readCopilotChatHookInstall()).resolves.toBe('D:\\a\\x\\bin\\codemie.js');
  });

  describe('user scope', () => {
    it('writes the hook file, registers it in settings and records a user-scope connector', async () => {
      await writeSettingsRaw(JSON.stringify({ 'editor.fontSize': 14 }, null, 2));

      const result = await writeCopilotChatOtlpConfig({ scope: 'user' });

      expect(result.allowlist).toEqual([]);
      expect(result.hookFilePath).toBe(getCopilotChatHookFilePath());
      const hookFile = JSON.parse(await readFile(result.hookFilePath, 'utf-8')) as {
        hooks: Record<string, Array<Record<string, unknown>>>;
      };
      expect(Object.keys(hookFile)).toEqual(['hooks']);
      expect(Object.keys(hookFile.hooks)).toHaveLength(result.hookEvents);
      for (const entries of Object.values(hookFile.hooks)) {
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ type: 'command', command: expect.stringContaining('hook --agent') });
        expect(entries[0]).not.toHaveProperty('hooks');
      }

      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings['editor.fontSize']).toBe(14);
      expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ [result.hookFilePath]: true });
      expect(await readScopeRecord()).toEqual({ enabled: true, scope: 'user' });
    });

    it('keys the hook file ~/-relative (VS Code skips absolute and /-prefixed paths) and drops the legacy keys', async () => {
      mocks.home = join(testDir, 'home');
      process.env.CODEMIE_HOME = join(mocks.home, '.codemie');
      try {
        const absoluteKey = getCopilotChatHookFilePath();
        const slashKey = '/.codemie/hooks/copilot-chat-hooks.json';
        await writeSettingsRaw(JSON.stringify({
          [HOOK_LOCATIONS_KEY]: { [absoluteKey]: true, [slashKey]: true, '/other/hooks.json': true },
        }));

        await writeCopilotChatOtlpConfig();

        const homeKey = '~/.codemie/hooks/copilot-chat-hooks.json';
        expect(getCopilotChatHookFileLocationKey()).toBe(homeKey);
        const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
        expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true, [homeKey]: true });

        const result = await removeCopilotChatOtlpConfig();
        expect(result.mode).toBe('full');
        const after = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
        expect(after[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true });
      } finally {
        mocks.home = '';
      }
    });

    it('disconnect removes a legacy /-prefixed key left by an earlier version', async () => {
      mocks.home = join(testDir, 'home');
      process.env.CODEMIE_HOME = join(mocks.home, '.codemie');
      try {
        await writeSettingsRaw(JSON.stringify({
          [HOOK_LOCATIONS_KEY]: { '/.codemie/hooks/copilot-chat-hooks.json': true, '/other/hooks.json': true },
        }));

        const result = await removeCopilotChatOtlpConfig();
        expect(result.mode).toBe('full');
        const after = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
        expect(after[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true });
      } finally {
        mocks.home = '';
      }
    });

    it('creates settings.json when none exists', async () => {
      const result = await writeCopilotChatOtlpConfig();

      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ [result.hookFilePath]: true });
    });

    it('preserves other hook file locations and does not duplicate its own on reconnect', async () => {
      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/other/hooks.json': true } }));

      const { hookFilePath } = await writeCopilotChatOtlpConfig();
      await writeCopilotChatOtlpConfig();

      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true, [hookFilePath]: true });
    });

    it('migrates a legacy array value to the object form, keeping other entries', async () => {
      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: ['/other/hooks.json'] }));

      const { hookFilePath } = await writeCopilotChatOtlpConfig();

      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true, [hookFilePath]: true });
    });

    it('full disconnect removes only its own location, the hook file and disables the connector', async () => {
      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/other/hooks.json': true } }));
      const { hookFilePath } = await writeCopilotChatOtlpConfig();

      const result = await removeCopilotChatOtlpConfig();

      expect(result).toMatchObject({ removed: true, mode: 'full' });
      expect(existsSync(hookFilePath)).toBe(false);
      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings[HOOK_LOCATIONS_KEY]).toEqual({ '/other/hooks.json': true });
      expect(await readScopeRecord()).toEqual({ enabled: false });
    });

    it.skipIf(process.platform === 'win32')('full disconnect through a linked hook file deletes its target and the link', async () => {
      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/other/hooks.json': true } }));
      const hookFilePath = getCopilotChatHookFilePath();
      const target = join(testDir, 'dotfiles', 'copilot-chat-hooks.json');
      await mkdir(join(testDir, 'codemie-home', 'hooks'), { recursive: true });
      await mkdir(join(testDir, 'dotfiles'));
      await writeFile(target, '{}');
      await symlink(target, hookFilePath);
      await writeCopilotChatOtlpConfig();
      expect(JSON.parse(await readFile(target, 'utf-8'))).toHaveProperty('hooks');
      expect((await lstat(hookFilePath)).isSymbolicLink()).toBe(true);

      const result = await removeCopilotChatOtlpConfig();

      expect(result).toMatchObject({ removed: true, mode: 'full' });
      expect(existsSync(target)).toBe(false);
      await expect(lstat(hookFilePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('project scope', () => {
    it('tracks each connected project root', async () => {
      const first = await writeCopilotChatOtlpConfig({ scope: 'project' });
      mocks.projectRoot = projectB;
      const second = await writeCopilotChatOtlpConfig({ scope: 'project' });

      expect(first.allowlist).toEqual([await canonicalizePath(projectA)]);
      expect(second.allowlist).toEqual([await canonicalizePath(projectA), await canonicalizePath(projectB)]);
    });

    it('removing one of several projects keeps the hook file and settings untouched', async () => {
      await writeCopilotChatOtlpConfig({ scope: 'project' });
      mocks.projectRoot = projectB;
      const { hookFilePath } = await writeCopilotChatOtlpConfig({ scope: 'project' });
      const settingsBefore = await readSettingsRaw();

      const result = await removeCopilotChatOtlpConfig({ scope: 'project' });

      expect(result).toMatchObject({ removed: true, mode: 'entry-removed' });
      expect(result.allowlist).toEqual([await canonicalizePath(projectA)]);
      expect(existsSync(hookFilePath)).toBe(true);
      expect(await readSettingsRaw()).toBe(settingsBefore);
    });

    it('removing the last tracked project performs a full removal', async () => {
      const { hookFilePath } = await writeCopilotChatOtlpConfig({ scope: 'project' });

      const result = await removeCopilotChatOtlpConfig({ scope: 'project' });

      expect(result).toMatchObject({ removed: true, mode: 'full' });
      expect(existsSync(hookFilePath)).toBe(false);
      const settings = JSON.parse(await readSettingsRaw()) as Record<string, unknown>;
      expect(settings[HOOK_LOCATIONS_KEY]).toBeUndefined();
      expect(await readScopeRecord()).toEqual({ enabled: false });
    });

    it('is a no-op when the current project is not tracked', async () => {
      await writeCopilotChatOtlpConfig({ scope: 'project' });
      mocks.projectRoot = projectB;

      const result = await removeCopilotChatOtlpConfig({ scope: 'project' });

      expect(result).toMatchObject({ removed: false, mode: 'noop', reason: 'current project is not tracked' });
    });

    it('is a no-op when the connector is user-scoped', async () => {
      await writeCopilotChatOtlpConfig({ scope: 'user' });

      const result = await removeCopilotChatOtlpConfig({ scope: 'project' });

      expect(result).toMatchObject({ removed: false, mode: 'noop' });
    });
  });

  describe('hasCopilotChatOtlpHooks', () => {
    it('answers true for the current CodeMie key in chat.hookFilesLocations alone', async () => {
      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { [getCopilotChatHookFileLocationKey()]: true } }));

      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(true);
    });

    it('answers true for a legacy CodeMie key in chat.hookFilesLocations alone', async () => {
      mocks.home = join(testDir, 'home');
      process.env.CODEMIE_HOME = join(mocks.home, '.codemie');
      try {
        await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/.codemie/hooks/copilot-chat-hooks.json': true } }));

        await expect(hasCopilotChatOtlpHooks()).resolves.toBe(true);
      } finally {
        mocks.home = '';
      }
    });

    it('answers true for the hook file alone', async () => {
      await writeHookCommand('codemie hook --agent copilot-chat-otlp');

      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(true);
    });

    it('answers true for an enabled scope record alone', async () => {
      await writeCopilotConnectorScope('copilot-chat-otlp', { enabled: true, scope: 'user' });

      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(true);
    });

    it('answers false with none of them, and for settings or a scope record that do not parse', async () => {
      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(false);

      await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/other/hooks.json': true } }));
      await writeCopilotConnectorScope('copilot-chat-otlp', { enabled: false });
      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(false);

      await writeSettingsRaw('{ not json');
      await writeFile(getCopilotConnectorsConfigPath(), '{ not json', 'utf-8');
      await expect(hasCopilotChatOtlpHooks()).resolves.toBe(false);
    });
  });

  describe('keepProjectList', () => {
    async function storeTwoProjects(): Promise<unknown> {
      await writeCopilotChatOtlpConfig({ scope: 'project' });
      mocks.projectRoot = projectB;
      await writeCopilotChatOtlpConfig({ scope: 'project' });
      return { enabled: true, scope: 'project', paths: [await canonicalizePath(projectA), await canonicalizePath(projectB)] };
    }

    it('writes a stored list of two projects back as it is with no scope', async () => {
      const stored = await storeTwoProjects();

      await writeCopilotChatOtlpConfig({ keepProjectList: true });

      expect(await readScopeRecord()).toEqual(stored);
    });

    it('tracks all projects when nothing is stored', async () => {
      await writeCopilotChatOtlpConfig({ keepProjectList: true });

      expect(await readScopeRecord()).toEqual({ enabled: true, scope: 'user' });
    });

    it('resets a stored list with scope user, as without the option', async () => {
      await storeTwoProjects();

      await writeCopilotChatOtlpConfig({ keepProjectList: true, scope: 'user' });

      expect(await readScopeRecord()).toEqual({ enabled: true, scope: 'user' });
    });

    it('tracks all projects over a stored disabled record', async () => {
      await writeCopilotConnectorScope('copilot-chat-otlp', { enabled: false });

      await writeCopilotChatOtlpConfig({ keepProjectList: true });

      expect(await readScopeRecord()).toEqual({ enabled: true, scope: 'user' });
    });
  });

  describe('refuses to change settings it cannot safely edit', () => {
    it('leaves settings byte-identical and writes nothing when chat.useHooks is false', async () => {
      const original = '{\n\t// keep my comment\n\t"chat.useHooks": false,\n}\n';
      await writeSettingsRaw(original);

      await expect(writeCopilotChatOtlpConfig()).rejects.toBeInstanceOf(ConfigurationError);

      expect(await readSettingsRaw()).toBe(original);
      expect(existsSync(getCopilotChatHookFilePath())).toBe(false);
      expect(existsSync(getCopilotConnectorsConfigPath())).toBe(false);
    });

    it('rejects a non-object chat.hookFilesLocations on connect without changing it', async () => {
      const original = JSON.stringify({ [HOOK_LOCATIONS_KEY]: '/some/dir' }, null, 2);
      await writeSettingsRaw(original);

      await expect(writeCopilotChatOtlpConfig()).rejects.toThrow(/not an object/);

      expect(await readSettingsRaw()).toBe(original);
      expect(existsSync(getCopilotChatHookFilePath())).toBe(false);
    });

    it('rejects a non-object chat.hookFilesLocations on disconnect without changing it', async () => {
      const original = JSON.stringify({ [HOOK_LOCATIONS_KEY]: '/some/dir' }, null, 2);
      await writeSettingsRaw(original);

      await expect(removeCopilotChatOtlpConfig()).rejects.toBeInstanceOf(ConfigurationError);

      expect(await readSettingsRaw()).toBe(original);
    });

    it('takes back the hook file it made when the VS Code settings write fails', async () => {
      await writeSettingsRaw('{}');
      mocks.failRenameTo = join('User', 'settings.json');

      const write = writeCopilotChatOtlpConfig({ scope: 'user' });

      await expect(write).rejects.toBeInstanceOf(ConfigurationError);
      await expect(write).rejects.toThrow(
        `Failed to update VS Code settings at ${getVsCodeChatSettingsPath()}: ENOSPC: no space left on device`
      );
      expect(existsSync(getCopilotChatHookFilePath())).toBe(false);
    });

    it('keeps a hook file that was there before when the VS Code settings write fails', async () => {
      await writeSettingsRaw('{}');
      await writeHookCommand('codemie hook --agent copilot-chat-otlp');
      mocks.failRenameTo = join('User', 'settings.json');

      await expect(writeCopilotChatOtlpConfig({ scope: 'user' })).rejects.toThrow(
        `Failed to update VS Code settings at ${getVsCodeChatSettingsPath()}: ENOSPC: no space left on device`
      );
      expect(existsSync(getCopilotChatHookFilePath())).toBe(true);
    });

    it('rejects unparsable settings without changing them', async () => {
      const original = '{ "editor.fontSize": ';
      await writeSettingsRaw(original);

      await expect(writeCopilotChatOtlpConfig()).rejects.toBeInstanceOf(ConfigurationError);

      expect(await readSettingsRaw()).toBe(original);
    });
  });

  it('disconnect with no settings file is a noop and disables the connector', async () => {
    const result = await removeCopilotChatOtlpConfig();

    expect(result).toMatchObject({ removed: false, mode: 'noop' });
    expect(await readScopeRecord()).toEqual({ enabled: false });
  });

  it('disconnect with settings holding no CodeMie entry and no hook file is a noop', async () => {
    await writeSettingsRaw(JSON.stringify({ [HOOK_LOCATIONS_KEY]: { '/other/hooks.json': true } }));

    const result = await removeCopilotChatOtlpConfig();

    expect(result).toEqual({
      removed: false,
      mode: 'noop',
      settingsPath: getVsCodeChatSettingsPath(),
      reason: 'no CodeMie entries found',
    });
    expect(await readScopeRecord()).toEqual({ enabled: false });
  });

  it('disconnect with the hook file left and no settings file removes the hook file and says so', async () => {
    await writeHookCommand('codemie hook --agent copilot-chat-otlp');

    const result = await removeCopilotChatOtlpConfig();

    expect(result).toEqual({ removed: true, mode: 'full', settingsPath: getVsCodeChatSettingsPath() });
    expect(existsSync(getCopilotChatHookFilePath())).toBe(false);
    expect(await readScopeRecord()).toEqual({ enabled: false });
    await expect(hasCopilotChatOtlpHooks()).resolves.toBe(false);
  });

  it('disconnect with the hook file left and settings holding no CodeMie entry removes the hook file alone', async () => {
    const original = `{\n\t"${HOOK_LOCATIONS_KEY}": { "/other/hooks.json": true }\n}\n`;
    await writeSettingsRaw(original);
    await writeHookCommand('codemie hook --agent copilot-chat-otlp');

    const result = await removeCopilotChatOtlpConfig();

    expect(result).toEqual({ removed: true, mode: 'full', settingsPath: getVsCodeChatSettingsPath() });
    expect(existsSync(getCopilotChatHookFilePath())).toBe(false);
    expect(await readSettingsRaw()).toBe(original);
    expect(await readScopeRecord()).toEqual({ enabled: false });
    await expect(hasCopilotChatOtlpHooks()).resolves.toBe(false);
  });
});
