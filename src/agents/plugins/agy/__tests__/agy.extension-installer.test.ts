/**
 * Antigravity CLI extension installer: target folder, bundled hooks, and the
 * localization of the root-level hooks.json.
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { AgentMetadata } from '../../../core/types.js';
import type { BaseExtensionInstaller } from '../../../core/extension/BaseExtensionInstaller.js';

const BUNDLED_EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');

const metadata = { name: 'agy' } as AgentMetadata;

interface FlatHookEntry {
  type: string;
  command: string;
  timeout: number;
}

type AgyHooksFile = Record<string, { enabled: boolean } & Record<string, FlatHookEntry[] | boolean>>;

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf-8')) as T;
}

describe('AgyExtensionInstaller target', () => {
  it('installs into ~/.gemini/config/plugins/codemie', async () => {
    const { AgyExtensionInstaller } = await import('../agy.extension-installer.js');

    expect(new AgyExtensionInstaller(metadata).getTargetPath()).toBe(
      join(homedir(), '.gemini', 'config', 'plugins', 'codemie'),
    );
  });
});

describe('bundled agy extension', () => {
  it('has a plugin manifest named codemie', async () => {
    const manifest = await readJson<{ name: string; version: string }>(join(BUNDLED_EXTENSION_DIR, 'plugin.json'));

    expect(manifest.name).toBe('codemie');
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('registers flat SessionStart and Stop command hooks with timeouts in seconds', async () => {
    const hooks = await readJson<AgyHooksFile>(join(BUNDLED_EXTENSION_DIR, 'hooks.json'));
    const expected: FlatHookEntry[] = [{ type: 'command', command: 'codemie hook', timeout: 60 }];

    expect(hooks.codemie.enabled).toBe(true);
    expect(hooks.codemie.SessionStart).toEqual(expected);
    expect(hooks.codemie.Stop).toEqual(expected);
  });
});

describe('AgyExtensionInstaller install', () => {
  let home = '';

  beforeEach(async () => {
    vi.resetModules();
    // getCommandPath('codemie') → fixed absolute path drives resolveCodemieBinary().
    vi.doMock('../../../../utils/processes.js', () => ({
      getCommandPath: vi.fn().mockResolvedValue('/abs/codemie'),
    }));
    home = await mkdtemp(join(tmpdir(), 'agy-ext-home-'));
  });

  afterEach(async () => {
    vi.doUnmock('../../../../utils/processes.js');
    await rm(home, { recursive: true, force: true });
  });

  async function createInstaller(): Promise<BaseExtensionInstaller> {
    const { AgyExtensionInstaller } = await import('../agy.extension-installer.js');
    const target = join(home, 'plugins', 'codemie');
    class TempHomeInstaller extends AgyExtensionInstaller {
      override getTargetPath(): string {
        return target;
      }
    }
    return new TempHomeInstaller(metadata);
  }

  it('copies the plugin and rewrites the root hooks.json commands to the absolute codemie path', async () => {
    const installer = await createInstaller();

    const result = await installer.install();

    expect(result).toMatchObject({ success: true, action: 'copied' });
    const hooks = await readJson<AgyHooksFile>(join(home, 'plugins', 'codemie', 'hooks.json'));
    expect(hooks.codemie.SessionStart).toEqual([{ type: 'command', command: '/abs/codemie hook', timeout: 60 }]);
    expect(hooks.codemie.Stop).toEqual([{ type: 'command', command: '/abs/codemie hook', timeout: 60 }]);
  });

  it('recognises an existing install by its root hooks.json', async () => {
    const installer = await createInstaller();
    await installer.install();

    const second = await installer.install();

    expect(second).toMatchObject({ success: true, action: 'already_exists' });
  });
});
