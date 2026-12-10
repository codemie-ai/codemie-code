import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home: string;
const codemie = (...parts: string[]): string => join(home, '.codemie', ...parts);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-teardown-'));
  vi.stubEnv('CODEMIE_HOME', codemie());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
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

  it('no local folder and Claude Code settings that do not parse: uninstalled as today', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ not json');
    const { uninstallTeardown } = await import('../local.js');
    const removeInstall = vi.fn(async () => {});

    await (await uninstallTeardown())(removeInstall);

    expect(removeInstall).toHaveBeenCalledTimes(1);
  });
});
