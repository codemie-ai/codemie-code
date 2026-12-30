/**
 * Orca detection: candidate order per platform, with injected lookups (no real Orca).
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { detectOrca, MACOS_ORCA_PATH, type OrcaDetectDeps } from '../detect.js';

function deps(files: string[] = [], onPath: Record<string, string> = {}): OrcaDetectDeps & { lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    fileExists: (p) => files.includes(p),
    getCommandPath: async (c) => {
      lookups.push(c);
      return onPath[c] ?? null;
    },
  };
}

describe('detectOrca', () => {
  it('prefers the ORCA_CLI_COMMAND override and looks nothing up', async () => {
    const d = deps([MACOS_ORCA_PATH], { orca: '/usr/bin/orca' });
    expect(await detectOrca('darwin', { ORCA_CLI_COMMAND: '/custom/orca' }, d)).toBe('/custom/orca');
    expect(d.lookups).toEqual([]);
  });

  it('ignores a blank override', async () => {
    const d = deps([], { orca: '/usr/bin/orca' });
    expect(await detectOrca('linux', { ORCA_CLI_COMMAND: '  ' }, d)).toBe('/usr/bin/orca');
  });

  it('finds the macOS app bundle binary before PATH', async () => {
    const d = deps([MACOS_ORCA_PATH], { orca: '/usr/bin/orca' });
    expect(await detectOrca('darwin', {}, d)).toBe(MACOS_ORCA_PATH);
  });

  it('falls back to PATH on macOS when the app bundle is absent', async () => {
    expect(await detectOrca('darwin', {}, deps([], { orca: '/opt/bin/orca' }))).toBe('/opt/bin/orca');
  });

  it('uses PATH only on linux and windows', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const d = deps([MACOS_ORCA_PATH], { orca: 'C:\\orca\\orca.exe' });
      expect(await detectOrca(platform, {}, d)).toBe('C:\\orca\\orca.exe');
    }
  });

  it('returns null when nothing is found', async () => {
    expect(await detectOrca('darwin', {}, deps())).toBeNull();
    expect(await detectOrca('linux', {}, deps([MACOS_ORCA_PATH]))).toBeNull();
  });
});
