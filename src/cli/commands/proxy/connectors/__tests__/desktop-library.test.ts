/**
 * Claude Desktop profile library I/O: lock, state record, strict apply
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

// Records the order of every atomic write; a path listed in `failOn` rejects instead of writing.
const writes = vi.hoisted(() => ({ order: [] as string[], failOn: undefined as string | undefined }));
vi.mock('@/utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/atomic-write.js')>();
  return {
    ...actual,
    writeJsonFileAtomic: async (filePath: string, data: unknown, options?: Parameters<typeof actual.writeJsonFileAtomic>[2]) => {
      if (writes.failOn !== undefined && filePath.endsWith(writes.failOn)) throw new Error('disk full');
      writes.order.push(filePath);
      return actual.writeJsonFileAtomic(filePath, data, options);
    },
  };
});

import { readLibrary } from '@/telemetry/clients/claude-desktop/claude-desktop.library.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import {
  applyCodemieProfile,
  getDesktopStatePath,
  readDesktopState,
  restoreUserProfile,
  withDesktopLock,
  type DesktopState,
} from '../desktop-library.js';
import { getDesktopConfigPath, getManagedMcpStatePath, withDesktopConfigLock } from '../desktop.js';

const LOCAL_KEY = 'test-local-key';

const USER_PROFILE = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'https://gateway.example.com',
  inferenceGatewayApiKey: 'user-secret-key',
  someSetting: 'user-value',
};
// What an earlier connect left: a sealed key beside the rest of the shape connect writes (static credentials, discovery
// on, no host limit). A sealed local gateway with any other shape is the user's own, not CodeMie's.
const LEGACY_PROFILE = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
  inferenceGatewayApiKey: '__sealed__:v1:QUJD',
  inferenceCredentialKind: 'static',
  modelDiscoveryEnabled: true,
  coworkEgressAllowedHosts: '["*"]',
};
const CODEMIE_PROFILE = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4002',
  inferenceGatewayApiKey: `${LOCAL_KEY}.claude-desktop`,
  managedMcpServers: '[]',
};
const NEW_CODEMIE_PROFILE = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4003',
  inferenceGatewayApiKey: `${LOCAL_KEY}.claude-desktop`,
};

function emptyState(overrides: Partial<DesktopState> = {}): Omit<DesktopState, 'applied' | 'previousAppliedId'> {
  return {
    version: 1,
    baseDir: '',
    codemieProfileId: null,
    sourceProfile: null,
    imported: { mcp: [], marketplaces: [], settings: [] },
    legacyProfiles: [],
    ...overrides,
  };
}

describe('desktop library', () => {
  let root: string;
  let baseDir: string;
  let libDir: string;
  let metaPath: string;

  async function seedLibrary(
    meta: Record<string, unknown>,
    profiles: Record<string, unknown>
  ): Promise<void> {
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
    for (const [id, content] of Object.entries(profiles)) {
      await writeFile(join(libDir, `${id}.json`), JSON.stringify(content, null, 2), 'utf-8');
    }
  }

  async function readJson(path: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'desktop-library-'));
    baseDir = join(root, 'Claude-3p');
    libDir = join(baseDir, 'configLibrary');
    metaPath = join(libDir, '_meta.json');
    vi.stubEnv('CODEMIE_HOME', join(root, '.codemie'));
    writes.order = [];
    writes.failOn = undefined;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await logger.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe('state record', () => {
    it('lives beside the other proxy state under the CodeMie home', () => {
      expect(getDesktopStatePath()).toBe(join(root, '.codemie', 'proxy', 'desktop-profile-state.json'));
    });

    it('is null when absent', async () => {
      await expect(readDesktopState()).resolves.toBeNull();
    });

    it('is null, not an error, when unreadable', async () => {
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(getDesktopStatePath(), '{ not json', 'utf-8');
      await expect(readDesktopState()).resolves.toBeNull();
    });

    it('is null when the version is not the one this code writes', async () => {
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(getDesktopStatePath(), JSON.stringify({ version: 7, baseDir }), 'utf-8');
      await expect(readDesktopState()).resolves.toBeNull();
    });
  });

  describe('applyCodemieProfile', () => {
    it('writes no file when the source profile changed since it was listed', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }] },
        { 'user-1': USER_PROFILE }
      );
      const before = await readLibrary(baseDir, LOCAL_KEY);
      const listedHash = before.profiles.get('user-1')!.hash;
      await writeFile(join(libDir, 'user-1.json'), JSON.stringify({ ...USER_PROFILE, someSetting: 'edited meanwhile' }), 'utf-8');
      const metaBefore = await readFile(metaPath, 'utf-8');

      await expect(applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: { id: 'user-1', hash: listedHash },
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      })).rejects.toThrow(ConfigurationError);

      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
      expect((await readdir(libDir)).sort()).toEqual(['_meta.json', 'user-1.json']);
      expect(existsSync(getDesktopStatePath())).toBe(false);
      expect(writes.order).toEqual([]);
    });

    it('keeps an unknown _meta.json field and every other entry, and applies the new profile', async () => {
      await seedLibrary(
        { appliedId: 'user-1', futureField: { keep: 'me' }, entries: [{ id: 'user-1', name: 'Mine', extra: 1 }, { id: 'other', name: 'Other' }] },
        { 'user-1': USER_PROFILE, other: { inferenceProvider: 'vertex' } }
      );

      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });

      const meta = await readJson(metaPath);
      expect(meta.futureField).toEqual({ keep: 'me' });
      expect(meta.appliedId).toBe(result.profileId);
      expect(meta.entries).toEqual([
        { id: 'user-1', name: 'Mine', extra: 1 },
        { id: 'other', name: 'Other' },
        { id: result.profileId, name: 'CodeMie Proxy' },
      ]);
      expect(await readJson(join(libDir, `${result.profileId}.json`))).toEqual(NEW_CODEMIE_PROFILE);
      expect(await readJson(join(libDir, 'user-1.json'))).toEqual(USER_PROFILE);
    });

    it('creates the library when Desktop has none yet', async () => {
      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      const meta = await readJson(metaPath);
      expect(meta).toEqual({ appliedId: result.profileId, entries: [{ id: result.profileId, name: 'CodeMie Proxy' }] });
    });

    it('writes the profile, then the record, then _meta.json last', async () => {
      await seedLibrary({ entries: [] }, {});
      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      expect(writes.order).toEqual([
        join(libDir, `${result.profileId}.json`),
        getDesktopStatePath(),
        metaPath,
      ]);
    });

    it('names the files already written when the _meta.json write fails', async () => {
      await seedLibrary({ entries: [] }, {});
      writes.failOn = '_meta.json';
      const attempt = applyCodemieProfile({
        baseDir, profileId: 'fixed-id', profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      await expect(attempt).rejects.toThrow(ConfigurationError);
      await expect(attempt).rejects.toThrow(join(libDir, 'fixed-id.json'));
      await expect(attempt).rejects.toThrow(getDesktopStatePath());
      await expect(attempt).rejects.toThrow(metaPath);
    });

    it('records the applied user profile as the one to restore', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }] },
        { 'user-1': USER_PROFILE }
      );
      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      expect(result.previousAppliedId).toBe('user-1');
      const state = await readDesktopState();
      expect(state).toMatchObject({ applied: true, previousAppliedId: 'user-1', codemieProfileId: result.profileId });
    });

    it('records no previous profile when the applied one is a legacy loopback gateway', async () => {
      await seedLibrary(
        { appliedId: 'legacy-1', entries: [{ id: 'legacy-1', name: 'Foundry Proxy' }] },
        { 'legacy-1': LEGACY_PROFILE }
      );
      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      expect(result.previousAppliedId).toBeNull();
    });

    it('keeps the earlier previous profile on a reconnect while CodeMie\'s own profile is applied', async () => {
      await seedLibrary(
        { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      const record: DesktopState = { ...emptyState({ baseDir, codemieProfileId: 'codemie-1' }), applied: true, previousAppliedId: 'user-1' };
      await writeFile(getDesktopStatePath(), JSON.stringify(record), 'utf-8');

      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir, codemieProfileId: 'codemie-1' }), localKey: LOCAL_KEY,
      });

      expect(result).toEqual({ profileId: 'codemie-1', previousAppliedId: 'user-1' });
      const meta = await readJson(metaPath);
      expect((meta.entries as unknown[]).length).toBe(2);
      expect(meta.appliedId).toBe('codemie-1');
    });

    it('reuses the profile the record names, not a second one, when a user profile is applied after a disconnect', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      const record: DesktopState = { ...emptyState({ baseDir, codemieProfileId: 'codemie-1' }), applied: false, previousAppliedId: null };
      await writeFile(getDesktopStatePath(), JSON.stringify(record), 'utf-8');

      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir, codemieProfileId: 'codemie-1' }), localKey: LOCAL_KEY,
      });

      expect(result).toEqual({ profileId: 'codemie-1', previousAppliedId: 'user-1', switchedFrom: 'Mine' });
      expect((await readJson(metaPath)).entries).toHaveLength(2);
    });

    it('adopts the entry named exactly "CodeMie Proxy" when no record exists', async () => {
      await seedLibrary(
        { entries: [{ id: 'by-name', name: 'CodeMie Proxy' }] },
        { 'by-name': CODEMIE_PROFILE }
      );
      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      expect(result.profileId).toBe('by-name');
      expect((await readJson(metaPath)).entries).toHaveLength(1);
    });

    it('does not rewrite a profile named "CodeMie Proxy" once a record exists for another id', async () => {
      await seedLibrary(
        { entries: [{ id: 'by-name', name: 'CodeMie Proxy' }] },
        { 'by-name': USER_PROFILE }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      const record: DesktopState = { ...emptyState({ baseDir, codemieProfileId: 'gone' }), applied: false, previousAppliedId: null };
      await writeFile(getDesktopStatePath(), JSON.stringify(record), 'utf-8');

      const result = await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      });
      expect(result.profileId).not.toBe('by-name');
      expect(await readJson(join(libDir, 'by-name.json'))).toEqual(USER_PROFILE);
    });

    it('lists a legacy profile once, by name, gateway host and key kind, without any key', async () => {
      await seedLibrary(
        { appliedId: 'legacy-1', entries: [{ id: 'legacy-1', name: 'Foundry Proxy' }] },
        { 'legacy-1': LEGACY_PROFILE }
      );
      const args = {
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      };
      await applyCodemieProfile(args);
      await applyCodemieProfile(args);

      const state = await readDesktopState();
      expect(state?.legacyProfiles).toHaveLength(1);
      expect(state?.legacyProfiles[0]).toMatchObject({ id: 'legacy-1', name: 'Foundry Proxy', gateway: '127.0.0.1:4001', keyKind: 'sealed' });
      expect(Number.isNaN(Date.parse(state!.legacyProfiles[0].seenAt))).toBe(false);
      const text = await readFile(getDesktopStatePath(), 'utf-8');
      expect(text).not.toContain('QUJD');
      expect(text).not.toContain('user-secret-key');
    });

    it('stores the imported lists and source profile it was given', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }] },
        { 'user-1': USER_PROFILE }
      );
      const hash = (await readLibrary(baseDir, LOCAL_KEY)).profiles.get('user-1')!.hash;
      await applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: { id: 'user-1', hash },
        state: emptyState({
          baseDir,
          sourceProfile: { kind: 'profile', id: 'user-1', name: 'Mine' },
          imported: { mcp: ['notes'], marketplaces: [], settings: ['someSetting'] },
        }),
        localKey: LOCAL_KEY,
      });
      expect(await readDesktopState()).toMatchObject({
        sourceProfile: { kind: 'profile', id: 'user-1', name: 'Mine' },
        imported: { mcp: ['notes'], marketplaces: [], settings: ['someSetting'] },
      });
    });

    it('refuses an unsafe profile id before writing anything', async () => {
      await seedLibrary({ entries: [] }, {});
      await expect(applyCodemieProfile({
        baseDir, profileId: '../escape', profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      })).rejects.toThrow(ConfigurationError);
      expect(writes.order).toEqual([]);
    });

    it('aborts with nothing written when a listed profile file is missing', async () => {
      await seedLibrary({ entries: [{ id: 'ghost', name: 'Ghost' }] }, {});
      await expect(applyCodemieProfile({
        baseDir, profileId: null, profile: NEW_CODEMIE_PROFILE, sourceHash: null,
        state: emptyState({ baseDir }), localKey: LOCAL_KEY,
      })).rejects.toThrow(join(libDir, 'ghost.json'));
      expect(writes.order).toEqual([]);
    });
  });

  describe('withDesktopLock', () => {
    // One lock for every Desktop-config writer: it is upstream's lock next to the managed-MCP marker, not a second one.
    const lockPath = (): string => `${getManagedMcpStatePath()}.lock`;

    it('runs the function, returns its value and removes the lock', async () => {
      await expect(withDesktopLock(async () => {
        expect(existsSync(lockPath())).toBe(true);
        return 42;
      })).resolves.toBe(42);
      expect(existsSync(lockPath())).toBe(false);
    });

    it('releases the lock when the function throws', async () => {
      await expect(withDesktopLock(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      expect(existsSync(lockPath())).toBe(false);
    });

    it('is the lock the legacy in-place remover takes: a second holder waits, whichever of them it is', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const order: string[] = [];
      const first = withDesktopLock(async () => { await held; order.push('connect'); });
      await vi.waitFor(() => expect(existsSync(lockPath())).toBe(true));

      const second = withDesktopConfigLock(getManagedMcpStatePath(), async () => { order.push('legacy remover'); });
      setTimeout(release, 100);
      await Promise.all([first, second]);
      expect(order).toEqual(['connect', 'legacy remover']);
    });

    it('is not reentrant: a second use inside the first waits for it and times out rather than running', async () => {
      let inner: Promise<string> | undefined;
      await withDesktopLock(async () => {
        inner = Promise.race([
          withDesktopLock(async () => 'ran'),
          new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 300)),
        ]);
        expect(await inner).toBe('still waiting');
      });
    });
  });

  describe('restoreUserProfile', () => {
    const CODEMIE_ENTRY = { id: 'codemie-1', name: 'CodeMie Proxy' };
    const IMPORTED = { mcp: ['notes'], marketplaces: ['team-market'], settings: ['someSetting'] };
    const SOURCE = { kind: 'profile' as const, id: 'user-1', name: 'Mine' };

    async function writeRecord(overrides: Partial<DesktopState> = {}): Promise<DesktopState> {
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      const record: DesktopState = {
        ...emptyState({ baseDir, codemieProfileId: 'codemie-1', sourceProfile: SOURCE, imported: IMPORTED }),
        applied: true,
        previousAppliedId: 'user-1',
        ...overrides,
      };
      await writeFile(getDesktopStatePath(), JSON.stringify(record, null, 2), 'utf-8');
      return record;
    }

    /** CodeMie's profile applied over the user's, both listed, with a field of Desktop's own the code does not know. */
    async function seedConnected(meta: Record<string, unknown> = {}): Promise<void> {
      await seedLibrary(
        { appliedId: 'codemie-1', futureField: { keep: 'me' }, entries: [{ id: 'user-1', name: 'Mine', extra: 1 }, CODEMIE_ENTRY], ...meta },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
    }

    it('re-points appliedId to the previous profile, leaves the CodeMie profile and every other index field, writes applied: false', async () => {
      await seedConnected();
      await writeRecord();
      const managedState = join(root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json');
      await writeFile(managedState, JSON.stringify({ names: ['Notion'] }), 'utf-8');
      const codemieBefore = await readFile(join(libDir, 'codemie-1.json'), 'utf-8');
      const userBefore = await readFile(join(libDir, 'user-1.json'), 'utf-8');

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: 'Mine', restored: true, outcome: 'restored', imported: IMPORTED, source: SOURCE });
      expect(await readJson(metaPath)).toEqual({
        appliedId: 'user-1',
        futureField: { keep: 'me' },
        entries: [{ id: 'user-1', name: 'Mine', extra: 1 }, CODEMIE_ENTRY],
      });
      expect(await readFile(join(libDir, 'codemie-1.json'), 'utf-8')).toBe(codemieBefore);
      expect(await readFile(join(libDir, 'user-1.json'), 'utf-8')).toBe(userBefore);
      expect(await readDesktopState()).toMatchObject({ codemieProfileId: 'codemie-1', applied: false, sourceProfile: SOURCE, imported: IMPORTED });
      expect(existsSync(managedState)).toBe(true);
      expect(writes.order).toEqual([metaPath, getDesktopStatePath()]);
    });

    it('restoreUserProfile restores when an unrelated listed profile is corrupt', async () => {
      await seedConnected({ entries: [{ id: 'user-1', name: 'Mine', extra: 1 }, CODEMIE_ENTRY, { id: 'stray', name: 'Stray' }] });
      await writeFile(join(libDir, 'stray.json'), '{nope', 'utf-8');
      await writeRecord();

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: 'Mine', restored: true, outcome: 'restored' });
      expect(await readJson(metaPath)).toMatchObject({ appliedId: 'user-1' });
    });

    it('restoreUserProfile still throws when the recorded profile file is corrupt', async () => {
      await seedConnected();
      await writeFile(join(libDir, 'codemie-1.json'), '{nope', 'utf-8');
      await writeRecord();
      const metaBefore = await readFile(metaPath, 'utf-8');

      await expect(restoreUserProfile(baseDir, LOCAL_KEY)).rejects.toThrow(ConfigurationError);

      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
    });

    it('restoreUserProfile still disconnects when the previously applied profile file is corrupt: nothing is restorable, the index is cleared', async () => {
      await seedConnected();
      await writeFile(join(libDir, 'user-1.json'), '{nope', 'utf-8');
      await writeRecord();

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: null, restored: false, outcome: 'cleared' });
      expect('appliedId' in (await readJson(metaPath))).toBe(false);
      expect(await readFile(join(libDir, 'user-1.json'), 'utf-8')).toBe('{nope');
      expect(await readDesktopState()).toMatchObject({ codemieProfileId: 'codemie-1', applied: false });
    });

    it('clears appliedId and says nothing is restorable when the previous profile is not in the index', async () => {
      await seedConnected();
      await writeRecord({ previousAppliedId: 'vanished' });

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: null, restored: false, outcome: 'cleared' });
      const meta = await readJson(metaPath);
      expect('appliedId' in meta).toBe(false);
      expect(meta.futureField).toEqual({ keep: 'me' });
      expect(meta.entries).toEqual([{ id: 'user-1', name: 'Mine', extra: 1 }, CODEMIE_ENTRY]);
      expect(await readDesktopState()).toMatchObject({ applied: false });
    });

    it('clears appliedId when no previous profile was recorded', async () => {
      await seedConnected();
      await writeRecord({ previousAppliedId: null });
      const result = await restoreUserProfile(baseDir, LOCAL_KEY);
      expect(result).toMatchObject({ applied: null, restored: false, outcome: 'cleared' });
    });

    it('does not restore a previous profile that now holds CodeMie\'s gateway', async () => {
      await seedLibrary(
        { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, CODEMIE_ENTRY] },
        { 'user-1': LEGACY_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
      await writeRecord();
      const result = await restoreUserProfile(baseDir, LOCAL_KEY);
      expect(result).toMatchObject({ restored: false, outcome: 'cleared' });
    });

    it('leaves a different applied profile applied and writes only applied: false, though the record said applied', async () => {
      await seedLibrary(
        { appliedId: 'other', entries: [{ id: 'user-1', name: 'Mine' }, CODEMIE_ENTRY, { id: 'other', name: 'Other' }] },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE, other: { ...USER_PROFILE, someSetting: 'other' } }
      );
      await writeRecord({ applied: true });
      const metaBefore = await readFile(metaPath, 'utf-8');

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: 'Other', restored: false, outcome: 'left-as-is', imported: IMPORTED, source: SOURCE });
      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
      expect(writes.order).toEqual([getDesktopStatePath()]);
      expect(await readDesktopState()).toMatchObject({ applied: false, codemieProfileId: 'codemie-1' });
    });

    it('drops a recorded id that no longer passes the loopback and key check, leaving the file and index unchanged', async () => {
      const edited = { ...USER_PROFILE, someSetting: 'edited into a user gateway' };
      await seedLibrary(
        { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, CODEMIE_ENTRY] },
        { 'user-1': USER_PROFILE, 'codemie-1': edited }
      );
      await writeRecord();
      const metaBefore = await readFile(metaPath, 'utf-8');
      const fileBefore = await readFile(join(libDir, 'codemie-1.json'), 'utf-8');

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ restored: false, outcome: 'record-dropped' });
      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
      expect(await readFile(join(libDir, 'codemie-1.json'), 'utf-8')).toBe(fileBefore);
      expect(await readDesktopState()).toMatchObject({ codemieProfileId: null, applied: false });
    });

    it('writes no record when the _meta.json write fails', async () => {
      await seedConnected();
      await writeRecord();
      const recordBefore = await readFile(getDesktopStatePath(), 'utf-8');
      const metaBefore = await readFile(metaPath, 'utf-8');
      writes.failOn = '_meta.json';

      const attempt = restoreUserProfile(baseDir, LOCAL_KEY);

      await expect(attempt).rejects.toThrow(ConfigurationError);
      await expect(attempt).rejects.toThrow(metaPath);
      expect(await readFile(getDesktopStatePath(), 'utf-8')).toBe(recordBefore);
      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
    });

    it('with no record and a legacy profile applied reports no-record and writes nothing', async () => {
      await seedLibrary(
        { appliedId: 'legacy-1', entries: [{ id: 'legacy-1', name: 'Foundry Proxy' }] },
        { 'legacy-1': LEGACY_PROFILE }
      );
      const metaBefore = await readFile(metaPath, 'utf-8');

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ outcome: 'no-record', restored: false });
      expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
      expect(writes.order).toEqual([]);
    });

    it('with no record, a library that cannot be read is left to the in-place remover', async () => {
      await seedLibrary({ appliedId: 'ghost', entries: [{ id: 'ghost', name: 'Ghost' }] }, {});
      await expect(restoreUserProfile(baseDir, LOCAL_KEY)).resolves.toMatchObject({ outcome: 'no-record' });
    });

    it('takes the record path for an applied profile adopted by the exact name "CodeMie Proxy", and creates no record', async () => {
      await seedLibrary(
        { appliedId: 'by-name', entries: [{ id: 'by-name', name: 'CodeMie Proxy' }] },
        { 'by-name': CODEMIE_PROFILE }
      );
      const fileBefore = await readFile(join(libDir, 'by-name.json'), 'utf-8');

      const result = await restoreUserProfile(baseDir, LOCAL_KEY);

      expect(result).toMatchObject({ applied: null, restored: false, outcome: 'cleared', imported: { mcp: [], marketplaces: [], settings: [] }, source: null });
      expect('appliedId' in (await readJson(metaPath))).toBe(false);
      expect(await readFile(join(libDir, 'by-name.json'), 'utf-8')).toBe(fileBefore);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('does not adopt by name once a record exists', async () => {
      await seedLibrary(
        { appliedId: 'by-name', entries: [{ id: 'by-name', name: 'CodeMie Proxy' }] },
        { 'by-name': CODEMIE_PROFILE }
      );
      await writeRecord({ codemieProfileId: 'elsewhere' });
      const result = await restoreUserProfile(baseDir, LOCAL_KEY);
      expect(result).toMatchObject({ outcome: 'record-dropped' });
      expect(await readJson(metaPath)).toMatchObject({ appliedId: 'by-name' });
    });

    it('ignores a record made for another Desktop directory', async () => {
      await seedConnected();
      await writeRecord({ baseDir: join(root, 'elsewhere') });
      const result = await restoreUserProfile(baseDir, LOCAL_KEY);
      expect(result).toMatchObject({ outcome: 'cleared' });
      expect(writes.order).toEqual([metaPath]);
    });

    it('refuses an unsafe previous id by never turning it into a path', async () => {
      await seedConnected();
      await writeRecord({ previousAppliedId: '../escape' });
      const result = await restoreUserProfile(baseDir, LOCAL_KEY);
      expect(result).toMatchObject({ restored: false, outcome: 'cleared' });
    });
  });

  describe('getDesktopConfigPath with a record', () => {
    async function writeRecord(overrides: Partial<DesktopState>): Promise<void> {
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      const record: DesktopState = { ...emptyState({ baseDir }), applied: false, previousAppliedId: null, ...overrides };
      await writeFile(getDesktopStatePath(), JSON.stringify(record), 'utf-8');
    }

    it('returns the CodeMie profile\'s path even when another profile is applied', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
      await writeRecord({ codemieProfileId: 'codemie-1' });
      expect(await getDesktopConfigPath(baseDir)).toBe(join(libDir, 'codemie-1.json'));
    });

    it('returns a fresh path, not the applied profile\'s, when the record\'s file is gone', async () => {
      await seedLibrary({ appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }] }, { 'user-1': USER_PROFILE });
      await writeRecord({ codemieProfileId: 'codemie-1' });
      const path = await getDesktopConfigPath(baseDir);
      expect(path).not.toBe(join(libDir, 'user-1.json'));
      expect(path).toMatch(/[0-9a-f-]{36}\.json$/);
    });

    it('ignores a record made for another Desktop directory', async () => {
      await seedLibrary(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
        { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE }
      );
      await writeRecord({ codemieProfileId: 'codemie-1', baseDir: join(root, 'elsewhere') });
      expect(await getDesktopConfigPath(baseDir)).toMatch(/[0-9a-f-]{36}\.json$/);
    });
  });
});
