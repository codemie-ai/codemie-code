import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncSettings } from '@/cli/commands/analytics/sync/types.js';
import type { LocalSwitchDeps } from '../local-switch.js';
import type { LocalPlanRun } from '../local-plan.js';

const SETTINGS: SyncSettings = { webhookUrl: 'https://hook.example.com/x', format: 'json', at: '03:00', includeExternal: 'always' };
const DONE: LocalPlanRun = {
  clients: [{ name: 'claude-code', state: 'done' }, { name: 'copilot-cli', state: 'absent' }, { name: 'copilot-chat', state: 'absent' }],
  undo: async () => {},
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-switch-'));
  vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
  mkdirSync(join(home, '.codemie'), { recursive: true });
  vi.resetModules();
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** A machine an install made before the local folder: every condition of the second switch met. */
async function deps(over: Partial<LocalSwitchDeps> = {}): Promise<LocalSwitchDeps & { runPlan: ReturnType<typeof vi.fn> }> {
  const { realLocalSwitchDeps } = await import('../local-switch.js');
  const runPlan = vi.fn(async () => DONE);
  return {
    ...realLocalSwitchDeps,
    readSettingsRaw: async () => JSON.stringify(SETTINGS),
    loadSettings: async () => SETTINGS,
    readCliConfig: async () => ({ profiles: [] }),
    readChoice: async () => ({ kind: 'none' }),
    destination: async () => null,
    readState: async () => null,
    runPlan,
    platform: 'darwin',
    ...over,
  } as LocalSwitchDeps & { runPlan: ReturnType<typeof vi.fn> };
}

describe('switchToLocalFolder', () => {
  it('an install made before the local folder: switched, the attempt recorded, the notice left', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps();

    expect(await switchToLocalFolder(d)).toEqual({ outcome: 'ok', text: 'local folder turned on: Clients set up: Claude Code; Not found: Copilot CLI, Copilot Chat' });
    expect(d.runPlan).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(home, '.codemie', 'analytics-local-notice.txt'), 'utf-8')).toBe(
      'The daily analytics job: local folder turned on: Clients set up: Claude Code; Not found: Copilot CLI, Copilot Chat\n'
    );
  });

  it('two runs at once: the second finds the attempt recorded and switches nothing', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps();

    const outcomes = await Promise.all([switchToLocalFolder(d), switchToLocalFolder(d)]);

    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome !== null)?.outcome).toBe('ok');
  });

  it('tried once: never again', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps();
    await switchToLocalFolder(d);

    expect(await switchToLocalFolder(d)).toBeNull();
    expect(d.runPlan).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a stored record', { readChoice: async () => ({ kind: 'local-folder' as const }) }],
    ['a CodeMie destination', { destination: async () => ({ kind: 'profile' as const, profile: 'work', targetUrl: '' }) }],
    ['the lead admitting nothing on this platform', { loadSettings: async () => ({ ...SETTINGS, includeExternal: 'never' as const }) }],
    ['a profile in the global config', { readCliConfig: async () => ({ profiles: ['work'] }) }],
    ['an email in the global config', { readCliConfig: async () => ({ profiles: [], userEmail: 'dev@example.com' }) }],
    ['a daemon state with an upstream', { readState: async () => ({ targetUrl: 'https://up.example.com' }) as never }],
    ['a read that fails', { readCliConfig: async () => { throw new Error('EACCES'); } }],
  ])('%s alone blocks it, and nothing is written', async (_name, over) => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps(over as Partial<LocalSwitchDeps>);

    expect(await switchToLocalFolder(d)).toBeNull();
    expect(d.runPlan).not.toHaveBeenCalled();
  });

  it('a connection record with an empty profile, as 0.17.5 wrote it, is no destination: switched', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(home, '.codemie', 'proxy-connection.json'), JSON.stringify({ version: 1, profile: '', updatedAt: '2026-11-01T00:00:00.000Z' }));
    const { codemieDestination } = await import('../destination.js');
    const { readBackgroundChoice } = await import('../stored-destination.js');
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps({ readChoice: readBackgroundChoice, destination: codemieDestination });

    expect((await switchToLocalFolder(d))?.outcome).toBe('ok');
  });

  it('settings holding local: true with a profile and an email: switched', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps({
      readSettingsRaw: async () => JSON.stringify({ ...SETTINGS, includeExternal: 'never', local: true, localJob: { node: '/n', entry: '/e' } }),
      loadSettings: async () => ({ ...SETTINGS, includeExternal: 'never' }),
      readCliConfig: async () => ({ profiles: ['work'], userEmail: 'dev@example.com' }),
    });

    expect((await switchToLocalFolder(d))?.outcome).toBe('ok');
    expect(d.runPlan).toHaveBeenCalled();
  });

  it('settings holding local: true over a project record: not switched', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps({
      readSettingsRaw: async () => JSON.stringify({ ...SETTINGS, local: true }),
      readChoice: async () => ({ kind: 'project', value: { project: 'P', environmentUrl: 'e', owner: 'o', loginUrl: 'l', savedAt: 1 } }),
    });

    expect(await switchToLocalFolder(d)).toBeNull();
  });

  it('a plan that fails half-way: warn, and the attempt stays recorded', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps({ runPlan: vi.fn(async () => { throw new Error('the lock is held'); }) });

    expect(await switchToLocalFolder(d)).toEqual({ outcome: 'warn', text: 'local folder not turned on: the lock is held' });
    expect(await switchToLocalFolder(d)).toBeNull();
  });
});

describe('a switch that fails after its plan', () => {
  it('an undo that rejects: the warn outcome naming the plan\'s failure and the undo\'s, no throw', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const { LocalPlanUndoError } = await import('../local-plan.js');
    const none: LocalPlanRun = {
      clients: [{ name: 'claude-code', state: 'absent' }, { name: 'copilot-cli', state: 'absent' }, { name: 'copilot-chat', state: 'absent' }],
      undo: async () => { throw new LocalPlanUndoError(['EACCES: permission denied']); },
    };
    const d = await deps({ runPlan: vi.fn(async () => none) });

    expect(await switchToLocalFolder(d)).toEqual({
      outcome: 'warn',
      text: 'local folder: no supported client could be set up; Not found: Claude Code, Copilot CLI, Copilot Chat; '
        + 'what the plan changed could not be undone: EACCES: permission denied',
    });
  });

  it('failedSwitch of a plan whose undo rejected: the warn outcome naming the plan\'s reason and the undo\'s', async () => {
    const { failedSwitch } = await import('../local-switch.js');
    const { LocalPlanUndoError } = await import('../local-plan.js');

    expect(failedSwitch(new LocalPlanUndoError(['EACCES: permission denied'], new Error('the lock is held')))).toEqual({
      outcome: 'warn',
      text: 'local folder: the lock is held; what the plan changed could not be undone: EACCES: permission denied',
    });
  });
});

describe('a plan error holding a secret', () => {
  it('the notice and the outcome\'s text hold no URL userinfo', async () => {
    const { switchToLocalFolder } = await import('../local-switch.js');
    const d = await deps({ runPlan: vi.fn(async () => { throw new Error('push to https://user:pass@git.example.com/r.git failed'); }) });

    expect(await switchToLocalFolder(d)).toEqual({ outcome: 'warn', text: 'local folder not turned on: push to https://***@git.example.com/r.git failed' });
    const notice = readFileSync(join(home, '.codemie', 'analytics-local-notice.txt'), 'utf-8');
    expect(notice).toBe('The daily analytics job: local folder not turned on: push to https://***@git.example.com/r.git failed\n');
  });
});

describe('the notice', () => {
  const argv = (...args: string[]): string[] => ['node', 'codemie', ...args];

  it('printed once on stderr by a command run in a terminal, then gone', async () => {
    const { printLocalNotice, writeLocalNotice } = await import('../local-notice.js');
    await writeLocalNotice('The daily analytics job: local folder turned on: Clients set up: Claude Code');
    const written: string[] = [];
    const stderr = { isTTY: true, write: (text: string) => written.push(text) };

    printLocalNotice(argv('proxy', 'status'), stderr);
    printLocalNotice(argv('proxy', 'status'), stderr);

    expect(written).toEqual(['The daily analytics job: local folder turned on: Clients set up: Claude Code\n']);
  });

  it.each([
    ['a hook', argv('hook', '--agent', 'claude-code-otlp'), true],
    ['the scheduled run', argv('analytics', 'sync', 'run', '--scheduled'), true],
    ['a --json output', argv('proxy', 'status', '--json'), true],
    ['no terminal', argv('proxy', 'status'), false],
  ])('%s prints none and leaves it', async (_name, args, isTTY) => {
    const { printLocalNotice, writeLocalNotice } = await import('../local-notice.js');
    await writeLocalNotice('line');
    const written: string[] = [];

    printLocalNotice(args, { isTTY, write: (text: string) => written.push(text) });

    expect(written).toEqual([]);
    expect(readFileSync(join(home, '.codemie', 'analytics-local-notice.txt'), 'utf-8')).toBe('line\n');
  });
});
