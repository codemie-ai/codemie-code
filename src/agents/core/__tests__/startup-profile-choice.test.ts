import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ProviderProfile } from '../../../env/types.js';
import { ConfigLoader } from '../../../utils/config.js';
import type { ProfileInfo } from '../../../cli/commands/profile/display.js';
import { chooseStartupProfile, promptStartupProfile, type StartupPromptIO } from '../startup-profile-choice.js';

const profile = (name: string): ProviderProfile => ({ name, provider: 'ai-run-sso', model: 'm' } as ProviderProfile);

function listing(...locals: string[]): ReturnType<typeof ConfigLoader.listProfiles> {
  return Promise.resolve([
    { name: 'G', active: true, profile: profile('G'), source: 'global' as const },
    ...locals.map(name => ({ name, active: name === locals[0], profile: profile(name), source: 'local' as const }))
  ]);
}

function mockConfigs(opts: { locals: string[]; globalActive?: string; globalProfiles?: string[] }): void {
  vi.spyOn(ConfigLoader, 'listProfiles').mockReturnValue(listing(...opts.locals));
  const names = opts.globalProfiles ?? ['G'];
  vi.spyOn(ConfigLoader, 'loadMultiProviderConfig').mockResolvedValue({
    version: 2,
    activeProfile: opts.globalActive ?? 'G',
    profiles: Object.fromEntries(names.map(n => [n, profile(n)]))
  } as never);
}

describe('chooseStartupProfile', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns with both local names and offers the global row first, then the local rows only', async () => {
    mockConfigs({ locals: ['L1', 'L2'] });
    const writeStderr = vi.fn();
    const prompt = vi.fn(async (_m: string, rows: ProfileInfo[]) => rows[0]);

    await chooseStartupProfile('/d', { canPrompt: true }, { prompt, writeStderr });

    const warning = writeStderr.mock.calls.map(c => String(c[0])).join('');
    expect(warning).toContain('L1');
    expect(warning).toContain('L2');
    const rows = prompt.mock.calls[0][1];
    expect(rows.map(r => [r.name, r.source, r.active])).toEqual([
      ['Continue with G', 'global', true],
      ['L1', 'local', false],
      ['L2', 'local', false]
    ]);
  });

  it('skips the choice when a config read fails, leaving the normal load to report it', async () => {
    vi.spyOn(ConfigLoader, 'listProfiles').mockRejectedValue(new Error('unreadable config'));
    const writeStderr = vi.fn();
    const prompt = vi.fn();

    await expect(chooseStartupProfile('/d', { canPrompt: true }, { prompt, writeStderr })).resolves.toEqual({});
    expect(writeStderr).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('shows sanitized row names but returns the real name for a local pick', async () => {
    mockConfigs({ locals: ['L\u001b[31m'] });
    const prompt = vi.fn(async (_m: string, rows: ProfileInfo[]) => rows[1]);
    const result = await chooseStartupProfile('/d', { canPrompt: true }, { prompt, writeStderr: vi.fn() });
    expect(prompt.mock.calls[0][1][1].name).not.toContain('\u001b');
    expect(result).toEqual({ name: 'L\u001b[31m' });
  });

  it('returns only the name for a local pick', async () => {
    mockConfigs({ locals: ['L'] });
    const result = await chooseStartupProfile('/d', { canPrompt: true }, {
      prompt: async (_m, rows) => rows[1],
      writeStderr: vi.fn()
    });
    expect(result).toEqual({ name: 'L' });
  });

  it('a global pick ignores the local profile, also when a local profile is named like the global one', async () => {
    mockConfigs({ locals: ['G'] });
    const prompt = vi.fn(async (_m: string, rows: ProfileInfo[]) => rows[0]);
    const result = await chooseStartupProfile('/d', { canPrompt: true }, { prompt, writeStderr: vi.fn() });
    expect(prompt.mock.calls[0][1]).toHaveLength(2);
    expect(result).toEqual({ name: 'G', ignoreLocalProfile: true });

    const local = await chooseStartupProfile('/d', { canPrompt: true }, { prompt: async (_m, rows) => rows[1], writeStderr: vi.fn() });
    expect(local).toEqual({ name: 'G' });
  });

  it('without prompt ability it warns, does not prompt and changes nothing', async () => {
    mockConfigs({ locals: ['L'] });
    const writeStderr = vi.fn();
    const prompt = vi.fn();
    expect(await chooseStartupProfile('/d', { canPrompt: false }, { prompt, writeStderr })).toEqual({});
    expect(writeStderr).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('stays silent with no local profiles or no global profile', async () => {
    for (const setup of [
      () => mockConfigs({ locals: [] }),
      () => mockConfigs({ locals: ['L'], globalActive: 'missing' })
    ]) {
      vi.restoreAllMocks();
      setup();
      const writeStderr = vi.fn();
      const prompt = vi.fn();
      expect(await chooseStartupProfile('/d', { canPrompt: true }, { prompt, writeStderr })).toEqual({});
      expect(writeStderr).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    }
  });

  it('survives a failing stderr write', async () => {
    mockConfigs({ locals: ['L'] });
    const writeStderr = vi.fn(() => { throw new Error('EPIPE'); });
    expect(await chooseStartupProfile('/d', { canPrompt: false }, { writeStderr })).toEqual({});
  });
});

describe('promptStartupProfile', () => {
  const rows: ProfileInfo[] = [
    { name: 'Continue with G', active: true, profile: profile('G'), source: 'global' },
    { name: 'L', active: false, profile: profile('L'), source: 'local' }
  ];

  let stdin: EventEmitter & {
    isTTY: boolean;
    setRawMode: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    setEncoding: ReturnType<typeof vi.fn>;
  };
  let exit: ReturnType<typeof vi.fn>;
  let io: StartupPromptIO;

  beforeEach(() => {
    stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn(),
      setEncoding: vi.fn()
    });
    exit = vi.fn();
    io = { stdin: stdin as never, stdout: { write: vi.fn() } as never, exit: exit as never };
  });

  it('Enter keeps the preselected global row and restores the terminal', async () => {
    const result = promptStartupProfile('m', rows, io);
    stdin.emit('data', '\r');
    expect(await result).toBe(rows[0]);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(stdin.pause).toHaveBeenCalled();
    expect(stdin.listenerCount('data')).toBe(0);
  });

  it('Down then Enter picks the first local row', async () => {
    const result = promptStartupProfile('m', rows, io);
    stdin.emit('data', '\u001b[B');
    stdin.emit('data', '\r');
    expect(await result).toBe(rows[1]);
  });

  it('Esc restores raw mode and exits 130', () => {
    void promptStartupProfile('m', rows, io);
    stdin.emit('data', '\u001b');
    expect(exit).toHaveBeenCalledWith(130);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(stdin.listenerCount('data')).toBe(0);
  });
});
