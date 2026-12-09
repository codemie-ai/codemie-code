/**
 * Launch-time offer of a global profile when a local one is in effect.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ConfigLoader } from '@/utils/config.js';
import type { MultiProviderConfig } from '@/env/types.js';
import type { ProfileInfo } from '@/cli/commands/profile/display.js';
import { offerGlobalProfileInsteadOfLocal } from '../global-profile-offer.js';

const globalConfig = (names: string[]): MultiProviderConfig => ({
  version: 2,
  activeProfile: names[0] ?? '',
  profiles: Object.fromEntries(names.map((name) => [name, { name, provider: 'litellm' }])) as MultiProviderConfig['profiles'],
});

function setup(localName: string | undefined, globalNames: string[]): void {
  vi.spyOn(ConfigLoader, 'getLocalProfileInUse').mockResolvedValue(localName);
  vi.spyOn(ConfigLoader, 'loadMultiProviderConfig').mockResolvedValue(globalConfig(globalNames));
  vi.spyOn(ConfigLoader, 'listProfiles').mockResolvedValue([]);
}

const pick = (rows: ProfileInfo[], index: number): ProfileInfo => rows[index];

describe('offerGlobalProfileInsteadOfLocal', () => {
  const writeStderr = vi.fn<(text: string) => void>();

  beforeEach(() => {
    writeStderr.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists the local profile first, then the global ones, and returns the picked global name', async () => {
    setup('team', ['work', 'other']);
    const prompt = vi.fn(async (_message: string, rows: ProfileInfo[]) => pick(rows, 2));

    const picked = await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: true }, { prompt, writeStderr });

    expect(picked).toBe('other');
    expect(prompt).toHaveBeenCalledOnce();
    const [message, rows] = prompt.mock.calls[0];
    expect(message).toContain('team');
    expect(rows.map((row) => [row.name, row.source, row.active])).toEqual([
      ['team', 'local', true],
      ['work', 'global', false],
      ['other', 'global', false],
    ]);
  });

  it('returns undefined when the user keeps the local profile', async () => {
    setup('team', ['work']);
    const prompt = vi.fn(async (_message: string, rows: ProfileInfo[]) => pick(rows, 0));

    expect(await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: true }, { prompt, writeStderr })).toBeUndefined();
  });

  it('prints a warning and shows no prompt when no global profile exists', async () => {
    setup('team', []);
    const prompt = vi.fn();

    const picked = await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: true }, { prompt, writeStderr });

    expect(picked).toBeUndefined();
    expect(prompt).not.toHaveBeenCalled();
    expect(writeStderr).toHaveBeenCalledOnce();
    expect(writeStderr.mock.calls[0][0]).toContain('team');
  });

  it('prints exactly one warning naming the profile, [Local] and --profile when it cannot prompt', async () => {
    setup('team', ['work']);
    const prompt = vi.fn();

    const picked = await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: false }, { prompt, writeStderr });

    expect(picked).toBeUndefined();
    expect(prompt).not.toHaveBeenCalled();
    expect(writeStderr).toHaveBeenCalledOnce();
    const text = writeStderr.mock.calls[0][0];
    expect(text).toContain('team');
    expect(text).toContain('[Local]');
    expect(text).toContain('--profile');
  });

  it('prints nothing and shows no prompt when a global profile is in use', async () => {
    setup(undefined, ['work']);
    const prompt = vi.fn();

    const picked = await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: true }, { prompt, writeStderr });

    expect(picked).toBeUndefined();
    expect(prompt).not.toHaveBeenCalled();
    expect(writeStderr).not.toHaveBeenCalled();
  });

  it('strips control characters from the profile names it prints', async () => {
    const esc = String.fromCharCode(27);
    setup(`te${esc}am`, [`wo${esc}rk`]);
    const prompt = vi.fn(async (_message: string, rows: ProfileInfo[]) => pick(rows, 0));

    await offerGlobalProfileInsteadOfLocal({ configDir: '/repo', canPrompt: true }, { prompt, writeStderr });

    // Colour codes from chalk legitimately contain ESC, so only the row names are checked for it.
    const rowNames = prompt.mock.calls[0][1].map((row) => row.name).join('\n');
    expect(rowNames).not.toContain(esc);
    expect(rowNames).toContain('team');
    expect(rowNames).toContain('work');
  });
});
