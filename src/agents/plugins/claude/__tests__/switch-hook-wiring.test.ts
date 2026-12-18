/**
 * The plugin ships the profile switch hook as the LAST UserPromptSubmit group, and
 * nothing that rewrites installed hooks may touch its command.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_DIR = 'src/agents/plugins/claude/plugin';
const HOOKS_REL = `${PLUGIN_DIR}/hooks/hooks.json`;
const SWITCH_COMMAND = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/switch-hook.mjs"';

interface Group { hooks: Array<Record<string, unknown>> }
interface HooksFile { hooks: Record<string, Group[]> }

const current = (): HooksFile => JSON.parse(readFileSync(join(process.cwd(), HOOKS_REL), 'utf-8')) as HooksFile;
const promptGroups = (file: HooksFile): Group[] => file.hooks.UserPromptSubmit;
const switchCommands = (file: HooksFile): string[] =>
  promptGroups(file).flatMap((g) => g.hooks).map((h) => h.command as string).filter((c) => c.includes('switch-hook'));

// Entries as committed before the switch hook was added (the group is appended, never merged in).
const BASELINE: Group[] = [
  {
    hooks: [
      {
        type: 'command',
        command: 'codemie hook',
        timeout: 180,
        statusMessage: 'Checking CodeMie sign-in. If a browser sign-in opened, finish it and your prompt will continue automatically',
      },
      { type: 'command', command: 'codemie sound UserPromptSubmit' },
    ],
  },
  { hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp --source plugin', timeout: 180 }] },
];

describe('switch hook wiring in hooks.json', () => {
  it('appends exactly one switch group, last, with a 10 s timeout', () => {
    const groups = promptGroups(current());
    const last = groups[groups.length - 1];
    expect(last.hooks).toEqual([{ type: 'command', command: SWITCH_COMMAND, timeout: 10 }]);
    expect(switchCommands(current())).toEqual([SWITCH_COMMAND]);
  });

  it('keeps every other UserPromptSubmit entry unchanged', () => {
    const groups = promptGroups(current());
    const others = groups.slice(0, -1);
    expect(others).toEqual(BASELINE);
  });

  it('adds no skill directory', () => {
    const skills = readdirSync(join(process.cwd(), PLUGIN_DIR, 'skills')).sort();
    expect(skills).toEqual([
      'codemie-analytics', 'codemie-assistant-builder', 'codemie-html-report',
      'codemie-humanizer', 'codemie-sdk', 'msgraph', 'report-issue',
    ]);
  });
});

describe('hook rewriters leave the switch command alone', () => {
  let home = '';
  let hooksFile = '';
  let settingsFile = '';
  const prevCodemieHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    vi.resetModules();
    home = await mkdtemp(join(tmpdir(), 'switch-wiring-'));
    process.env.CODEMIE_HOME = join(home, '.codemie');
    vi.doMock('os', async (imp) => ({ ...(await imp<typeof import('os')>()), homedir: () => home }));
    vi.doMock('../../../../utils/logger.js', () => ({
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('@/utils/hook-command.js', async (imp) => ({
      ...(await imp<typeof import('../../../../utils/hook-command.js')>()),
      resolveCodemieBinary: async () => '"/opt/codemie/bin/codemie"',
    }));
    const raw = readFileSync(join(process.cwd(), HOOKS_REL), 'utf-8');
    hooksFile = join(home, '.codemie', 'claude-plugin', 'hooks', 'hooks.json');
    settingsFile = join(home, '.claude', 'settings.json');
    await mkdir(join(home, '.codemie', 'claude-plugin', 'hooks'), { recursive: true });
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(hooksFile, raw);
    await writeFile(settingsFile, raw);
  });

  afterEach(async () => {
    vi.doUnmock('os');
    vi.doUnmock('@/utils/hook-command.js');
    if (prevCodemieHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = prevCodemieHome;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });

  const switchIn = async (file: string): Promise<string[]> =>
    switchCommands(JSON.parse(await readFile(file, 'utf-8')) as HooksFile);

  it('localizeInstalledHooks', async () => {
    // The hook is not installed on Windows, so pin the platform: this case is about the pinned command.
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const { ClaudePluginInstaller } = await import('../claude.plugin-installer.js');
      const installer = new ClaudePluginInstaller({
        name: 'claude', displayName: 'Claude Code', description: 't', npmPackage: 'x', cliCommand: 'claude',
        envMapping: {}, supportedProviders: [], dataPaths: { home: '.claude' },
      } as never);
      await (installer as unknown as { localizeInstalledHooks(p: string): Promise<void> })
        .localizeInstalledHooks(join(home, '.codemie', 'claude-plugin'));
      // The switch hook is pinned to the absolute node of this process, and stays so on a second run.
      const pinned = `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/switch-hook.mjs"`;
      expect(await switchIn(hooksFile)).toEqual([pinned]);
      await (installer as unknown as { localizeInstalledHooks(p: string): Promise<void> })
        .localizeInstalledHooks(join(home, '.codemie', 'claude-plugin'));
      expect(await switchIn(hooksFile)).toEqual([pinned]);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it.each([['win32', false], ['darwin', true], ['linux', true]])('installs the switch hook on %s: %s', async (platform, present) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const { ClaudePluginInstaller } = await import('../claude.plugin-installer.js');
      const installer = new ClaudePluginInstaller({
        name: 'claude', displayName: 'Claude Code', description: 't', npmPackage: 'x', cliCommand: 'claude',
        envMapping: {}, supportedProviders: [], dataPaths: { home: '.claude' },
      } as never);
      await (installer as unknown as { localizeInstalledHooks(p: string): Promise<void> })
        .localizeInstalledHooks(join(home, '.codemie', 'claude-plugin'));
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    const commands = await switchIn(hooksFile);
    expect(commands.length).toBe(present ? 1 : 0);
    const file = JSON.parse(await readFile(hooksFile, 'utf-8')) as HooksFile;
    // Every other prompt hook stays.
    expect(promptGroups(file).slice(0, 2).length).toBe(2);
  });

  it('migrations 006 and 008', async () => {
    const { RewriteHookCommandPathsMigration } = await import('../../../../migrations/006-resolve-hook-command-paths.migration.js');
    await import('../../../../migrations/008-repair-hook-shell-and-stale-paths.migration.js');
    const { MigrationRegistry } = await import('../../../../migrations/registry.js');
    await new RewriteHookCommandPathsMigration().up();
    expect(await switchIn(hooksFile)).toEqual([SWITCH_COMMAND]);
    await MigrationRegistry.get('008-repair-hook-shell-and-stale-paths')?.up();
    expect(await switchIn(hooksFile)).toEqual([SWITCH_COMMAND]);
  });

  it('migrations 009 and 011', async () => {
    const { RaiseOtlpPromptHookTimeoutMigration } = await import('../../../../migrations/009-raise-otlp-prompt-hook-timeout.migration.js');
    const { LocalizeOtlpHookCommandsMigration } = await import('../../../../migrations/011-localize-otlp-hook-commands.migration.js');
    await new RaiseOtlpPromptHookTimeoutMigration().up();
    await new LocalizeOtlpHookCommandsMigration().up();
    expect(await switchIn(settingsFile)).toEqual([SWITCH_COMMAND]);
    const out = JSON.parse(await readFile(settingsFile, 'utf-8')) as HooksFile;
    const sw = promptGroups(out).flatMap((g) => g.hooks).find((h) => h.command === SWITCH_COMMAND);
    expect(sw?.timeout).toBe(10);
  });
});
