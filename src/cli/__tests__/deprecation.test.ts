import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import {
  DEPRECATION_REMOVE_ON,
  deprecate,
  deprecatedOption,
  deprecatedCommand,
  removedCommand,
  removedOption,
  listDeprecations,
  isSilentInvocation,
} from '../deprecation.js';

const entry = { kind: 'deprecated' as const, old: 'codemie old-thing', replacement: 'codemie new-thing' };

describe('deprecation', () => {
  let write: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.exitCode = undefined;
  });
  afterEach(() => {
    write.mockRestore();
    process.exitCode = undefined;
  });

  it('deprecate writes one stderr line with old, replacement and removal date', () => {
    deprecate(entry, { json: false });
    expect(write).toHaveBeenCalledTimes(1);
    const line = String(write.mock.calls[0][0]);
    expect(line).toContain('codemie old-thing');
    expect(line).toContain('codemie new-thing');
    expect(line).toContain(DEPRECATION_REMOVE_ON);
    expect(line.trim().split('\n')).toHaveLength(1);
  });

  it('deprecate still writes under json', () => {
    deprecate(entry, { json: true });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('deprecate is silent in a hook context', () => {
    const argv = process.argv;
    process.argv = ['node', 'codemie', 'hook'];
    try {
      deprecate(entry);
    } finally {
      process.argv = argv;
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('deprecatedOption is hidden from help and registers its entry', () => {
    const cmd = new Command('x').addOption(
      deprecatedOption({ ...entry, old: '--legacy' }, '--legacy', 'legacy flag')
    );
    expect(cmd.helpInformation()).not.toContain('--legacy');
    expect(listDeprecations().some((e) => e.old === '--legacy')).toBe(true);
  });

  it('deprecatedCommand is hidden and calls deprecate before action', async () => {
    const parent = new Command('p');
    const sub = deprecatedCommand({ ...entry, old: 'p legacy-cmd' }, 'legacy-cmd').action(() => {});
    parent.addCommand(sub);
    expect(parent.helpInformation()).not.toContain('legacy-cmd');
    await parent.parseAsync(['legacy-cmd'], { from: 'user' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0][0])).toContain('p legacy-cmd');
  });

  it('removedCommand fails naming the replacement with exitCode 1', async () => {
    const parent = new Command('p');
    parent.addCommand(
      removedCommand({ kind: 'removed', old: 'p gone', replacement: 'p fresh' }, 'gone')
    );
    await parent.parseAsync(['gone', '--whatever', 'extra'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(String(write.mock.calls[0][0])).toContain('p fresh');
  });

  it('using a removedOption sets exitCode 1 naming the replacement', async () => {
    const cmd = new Command('x')
      .addOption(removedOption({ kind: 'removed', old: '--gone', replacement: '--fresh' }, '--gone'))
      .action(() => {});
    expect(cmd.helpInformation()).not.toContain('--gone');
    await cmd.parseAsync(['--gone'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(String(write.mock.calls[0][0])).toContain('--fresh');
  });

  it('isSilentInvocation is the silence rule: hook and scheduled runs only', () => {
    const argv = process.argv;
    try {
      process.argv = ['node', 'codemie', 'hook'];
      expect(isSilentInvocation()).toBe(true);
      process.argv = ['node', 'codemie', 'analytics', 'sync', 'run', '--scheduled'];
      expect(isSilentInvocation()).toBe(true);
      process.argv = ['node', 'codemie', 'proxy', 'status'];
      expect(isSilentInvocation()).toBe(false);
    } finally {
      process.argv = argv;
    }
  });

  it('the session-analytics notice adds no registry entry and no removal date', async () => {
    const { SESSION_ANALYTICS_NOTICE, printSessionAnalyticsNotice } = await import(
      '../commands/proxy/session-analytics-notice.js'
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = listDeprecations().length;
    try {
      printSessionAnalyticsNotice();
    } finally {
      log.mockRestore();
    }
    expect(listDeprecations()).toHaveLength(before);
    expect(SESSION_ANALYTICS_NOTICE).not.toMatch(/deprecat|removal|remove|\d{4}-\d{2}-\d{2}/i);
    // One stderr line, stdout untouched (Behaviour 8, CR-019).
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0][0])).toContain(SESSION_ANALYTICS_NOTICE);
    expect(String(write.mock.calls[0][0]).endsWith('\n')).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  describe('every flag released up to v0.17.5 still parses', () => {
    const longFlags = (cmd: Command): string[] => cmd.options.map((o) => o.long ?? '');
    const sub = (parent: Command, name: string): Command => {
      const found = parent.commands.find((c) => c.name() === name);
      if (!found) throw new Error(`missing command ${name}`);
      return found;
    };

    it('codemie hook', async () => {
      const { createHookCommand } = await import('../commands/hook.js');
      expect(longFlags(createHookCommand())).toEqual(expect.arrayContaining(['--agent', '--event']));
    });

    it('codemie proxy connect', async () => {
      const { createProxyCommand } = await import('../commands/proxy/index.js');
      expect(longFlags(sub(createProxyCommand(), 'connect'))).toEqual(
        expect.arrayContaining([
          '--claude-desktop', '--vscode', '--vscode-claude-code', '--codex-desktop', '--model', '--omp',
          '--profile', '--overwrite', '--force', '--verbose', '--insiders', '--scope', '--yes', '--silent',
          '--include-personal-subscriptions', '--claude-otlp', '--copilot-otlp',
        ])
      );
    });

    it('codemie proxy analytics subcommands', async () => {
      const { createProxyCommand } = await import('../commands/proxy/index.js');
      const analytics = sub(createProxyCommand(), 'analytics');
      const names = analytics.commands.map((c) => c.name());
      expect(names).toEqual(expect.arrayContaining(['disable', 'enable', 'exclude', 'include', 'status']));
      for (const name of ['disable', 'enable', 'exclude', 'include', 'status']) {
        expect(longFlags(sub(analytics, name))).toEqual(
          expect.arrayContaining(['--claude-otlp', '--copilot-otlp', '--claude-code-otlp', '--copilot-cli-otlp', '--copilot-chat-otlp'])
        );
      }
      expect(longFlags(sub(analytics, 'status'))).toContain('--json');
    });
  });
});
