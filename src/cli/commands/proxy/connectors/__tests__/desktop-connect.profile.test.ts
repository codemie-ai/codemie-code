/**
 * The CodeMie profile, the managed-MCP marker and the lock around `connectDesktop`, ported from the removed
 * `writeDesktopConfig` tests (the old line is in each title)
 * @group unit
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';

// `onWrite` sees every atomic write before it happens.
const writes = vi.hoisted(() => ({ onWrite: undefined as ((path: string) => void) | undefined }));
vi.mock('@/utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/atomic-write.js')>();
  return {
    ...actual,
    writeJsonFileAtomic: async (filePath: string, data: unknown, options?: Parameters<typeof actual.writeJsonFileAtomic>[2]) => {
      writes.onWrite?.(filePath);
      return actual.writeJsonFileAtomic(filePath, data, options);
    },
  };
});

// A rename onto `target` fails once `skip` earlier renames onto it have gone through (a crash between two marker writes).
const renameFault = vi.hoisted(() => ({ target: undefined as string | undefined, skip: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (renameFault.target !== undefined && String(to) === renameFault.target) {
        if (renameFault.skip > 0) {
          renameFault.skip -= 1;
        } else {
          renameFault.target = undefined;
          throw new Error('injected: crash before the managed-state commit');
        }
      }
      return actual.rename(from, to);
    },
  };
});

import { isDesktopPointedAtLocalProxy, readDesktopGatewayConfig } from '@/telemetry/clients/claude-desktop/claude-desktop.gateway.js';
import { ConfigurationError } from '@/utils/errors.js';
import { getManagedMcpStatePath, removeDesktopConfig } from '../desktop.js';
import { getDesktopStatePath } from '../desktop-library.js';
import { CODEMIE_MARKED, GATEWAY_KEY, daemonState, useConnectHarness, type MarkerRecord } from './desktop-connect.harness.js';

const NAMED_KEY = `${GATEWAY_KEY}.claude-desktop`;
const LOCAL = 'http://127.0.0.1:4001';
// Disconnect reads the daemon key from the state file, which these tests do not write: the default key.
const DISCONNECT_KEY = 'codemie-proxy';
const UUID = /^[0-9a-f-]{36}$/;
const SAMPLE = { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true };
const OTHER = { name: 'other', url: 'https://mcp.example.com/mcp/other', transport: 'http' as const, oauth: true };
const EDITED_URL = 'https://my-fork.example.com/mcp';
const OLD_SERVER = { name: 'oldserver', url: 'https://mine.example.com/mcp', transport: 'http', oauth: false };
const sampleV = (n: number): typeof SAMPLE => ({ ...SAMPLE, url: `https://mcp.example.com/mcp/sample-v${n}` });

describe('connectDesktop CodeMie profile (ported from writeDesktopConfig)', () => {
  const h = useConnectHarness();
  const codemieEntry = (id = 'reuse-id'): Record<string, unknown> => ({ appliedId: id, entries: [{ id, name: 'CodeMie Proxy' }] });

  describe('models check', () => {
    it('forwards the profile project to the model check and writes no model list, leaving it to Desktop discovery (:673)', async () => {
      const result = await h.connect({ state: daemonState({ project: 'router-demo' }) });

      expect(h.fetchModels).toHaveBeenCalledWith(LOCAL, GATEWAY_KEY, 'router-demo');
      const config = await h.readJson(result.configPath as string);
      expect(config.inferenceModels).toBeUndefined();
      expect(config.modelDiscoveryEnabled).toBe(true);
    });

    it('connects a project whose Claude models match none of the curated set (:702)', async () => {
      h.fetchModels.mockResolvedValue([{ id: 'claude-opus-4-5-20251101', isRouter: false }, { id: 'claude-3-haiku-20240307', isRouter: false }]);

      const result = await h.connect({ state: daemonState({ project: 'legacy-claude' }) });

      expect((await h.readJson(result.configPath as string)).modelDiscoveryEnabled).toBe(true);
    });

    it('names the project when it allows no Claude models (:691)', async () => {
      h.fetchModels.mockResolvedValue([]);

      await expect(h.connect({ state: daemonState({ project: 'no-claude' }) }))
        .rejects.toThrow(/Project "no-claude" does not allow any Claude models/);
    });

    it('fails fast, naming the proxy, when discovery returns nothing and there is no project (:942)', async () => {
      h.fetchModels.mockResolvedValue([]);

      await expect(h.connect()).rejects.toThrow('Local proxy did not expose any Claude models');
      expect(await h.snapshotLibrary()).toEqual({});
    });

    it('still writes the profile when the upstream model catalog fails (:714)', async () => {
      h.fetchModels.mockResolvedValue(null);

      const result = await h.connect({ state: daemonState({ project: 'p1' }) });

      expect((await h.readJson(result.configPath as string)).modelDiscoveryEnabled).toBe(true);
    });

    it('checks the catalog with the shared key, writes the named key, and reads back as pointed at the local proxy (:988)', async () => {
      const result = await h.connect();

      expect(h.fetchModels.mock.calls[0][1]).toBe(GATEWAY_KEY);
      expect((await h.readJson(result.configPath as string)).inferenceGatewayApiKey).toBe(NAMED_KEY);
      const gateway = await readDesktopGatewayConfig(h.baseDir);
      expect(gateway).toEqual({ port: 4001, apiKey: NAMED_KEY });
      expect(isDesktopPointedAtLocalProxy(gateway, GATEWAY_KEY)).toBe(true);
    });
  });

  describe('which entry is written', () => {
    it('writes the entry the connect gate resolved, even when it is not in the library yet (:763)', async () => {
      const otherDaemon = JSON.stringify({ inferenceProvider: 'gateway', inferenceGatewayBaseUrl: LOCAL, inferenceGatewayApiKey: 'another-daemon-key' });
      await h.seed({ appliedId: 'm', entries: [{ id: 'm', name: 'Default' }] }, { m: otherDaemon });

      const result = await h.connect({ targetConfigPath: join(h.libDir, 'gate-resolved.json') });

      expect(result.profileId).toBe('gate-resolved');
      expect(result.switchedFrom).toBe('Default');
      expect(await readFile(join(h.libDir, 'm.json'), 'utf-8')).toBe(otherDaemon);
      const meta = await h.readJson(h.metaPath);
      expect(meta.appliedId).toBe('gate-resolved');
      expect(meta.entries).toEqual([{ id: 'm', name: 'Default' }, { id: 'gate-resolved', name: 'CodeMie Proxy' }]);
    });

    it('accepts a pinned target when no CodeMie entry exists yet (:2989)', async () => {
      const result = await h.connect({ targetConfigPath: join(h.libDir, 'pinned-new.json') });

      expect(result.configPath).toBe(join(h.libDir, 'pinned-new.json'));
    });

    it('writes a fresh UUID profile and touches nothing outside the library when appliedId leads outside it (:866)', async () => {
      await h.seed({ appliedId: '../outside', entries: [] }, {});
      const outside = JSON.stringify(CODEMIE_MARKED);
      await writeFile(join(h.baseDir, 'outside.json'), outside, 'utf-8');

      const result = await h.connect();

      const meta = await h.readJson(h.metaPath);
      expect(meta.appliedId).toMatch(UUID);
      expect(result.configPath).toBe(join(h.libDir, `${meta.appliedId}.json`));
      expect(existsSync(result.configPath as string)).toBe(true);
      expect(await readFile(join(h.baseDir, 'outside.json'), 'utf-8')).toBe(outside);
    });

    it('writes a fresh UUID profile when appliedId is empty (:880)', async () => {
      await h.seed({ appliedId: '', entries: [] }, {});

      const result = await h.connect();

      const meta = await h.readJson(h.metaPath);
      expect(meta.appliedId).toMatch(UUID);
      expect(result.configPath).toBe(join(h.libDir, `${meta.appliedId}.json`));
      expect(existsSync(join(h.libDir, '.json'))).toBe(false);
    });

    it('appends a CodeMie entry and leaves a stale non-gateway applied entry alone (:892)', async () => {
      const stale = JSON.stringify({ someUserPreference: 'keep-me', inferenceGatewayBaseUrl: 'http://stale' });
      await h.seed({ appliedId: 'reuse-id', entries: [{ id: 'reuse-id', name: 'X' }] }, { 'reuse-id': stale });

      const result = await h.connect();

      const meta = await h.readJson(h.metaPath);
      expect(result.switchedFrom).toBe('X');
      expect(meta.entries).toEqual([{ id: 'reuse-id', name: 'X' }, { id: meta.appliedId, name: 'CodeMie Proxy' }]);
      expect((await h.readJson(result.configPath as string)).inferenceGatewayBaseUrl).toBe(LOCAL);
      expect(await readFile(join(h.libDir, 'reuse-id.json'), 'utf-8')).toBe(stale);
    });

    it('creates a new CodeMie entry and leaves a foreign applied sealed gateway byte-identical (:2746)', async () => {
      const foreign = JSON.stringify({ ...CODEMIE_MARKED, inferenceGatewayApiKey: '__sealed__:v1:QUJD', someUserPreference: 'third-party' });
      await h.seed({ appliedId: 'f', entries: [{ id: 'f', name: 'Third Party' }] }, { f: foreign });

      const result = await h.connect();

      expect(result.configPath).not.toBe(join(h.libDir, 'f.json'));
      expect(result.switchedFrom).toBe('Third Party');
      expect(await readFile(join(h.libDir, 'f.json'), 'utf-8')).toBe(foreign);
      const meta = await h.readJson(h.metaPath);
      expect(meta.entries).toEqual([{ id: 'f', name: 'Third Party' }, { id: meta.appliedId, name: 'CodeMie Proxy' }]);
    });

    it('leaves a profile named CodeMie Proxy that runs on another provider (bedrock) alone and writes a new one beside it (:969, :1020 as the live path treats it)', async () => {
      const bedrock = JSON.stringify({ inferenceProvider: 'bedrock', inferenceBedrockRegion: 'us-east-1', unrelatedUserKey: 'kept' });
      await h.seed(codemieEntry(), { 'reuse-id': bedrock });

      const result = await h.connect();

      expect(result.profileId).not.toBe('reuse-id');
      expect(await readFile(join(h.libDir, 'reuse-id.json'), 'utf-8')).toBe(bedrock);
    });
  });

  describe('keys of an existing CodeMie profile', () => {
    it('keeps non-inference keys and overwrites the gateway URL (:912)', async () => {
      await h.seed(codemieEntry(), { 'reuse-id': { someUserPreference: 'keep-me', inferenceGatewayBaseUrl: 'http://stale' } });

      const result = await h.connect();

      const config = await h.readJson(result.configPath as string);
      expect(result.profileId).toBe('reuse-id');
      expect(config.someUserPreference).toBe('keep-me');
      expect(config.inferenceGatewayBaseUrl).toBe(LOCAL);
    });

    it('rewrites a profile named CodeMie Proxy that holds the shared key to the named key, also on a second connect (:1000)', async () => {
      await h.seed(codemieEntry('shared-key-config'), {
        'shared-key-config': { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: LOCAL, inferenceGatewayApiKey: GATEWAY_KEY },
      });

      await h.connect();
      const second = await h.connect();

      expect(second.profileId).toBe('shared-key-config');
      expect((await h.readJson(second.configPath as string)).inferenceGatewayApiKey).toBe(NAMED_KEY);
    });

    it('removes a model list written by an earlier connect, so Desktop discovers models (:927)', async () => {
      await h.seed(codemieEntry(), {
        'reuse-id': { inferenceModels: JSON.stringify([{ name: 'claude-sonnet-4-5-20250929' }]), modelDiscoveryEnabled: false },
      });

      const result = await h.connect();

      const config = await h.readJson(result.configPath as string);
      expect(config.inferenceModels).toBeUndefined();
      expect(config.modelDiscoveryEnabled).toBe(true);
    });

    it('overwrites the four inference keys, ending on the gateway provider with the named key and the bearer scheme (:969)', async () => {
      await h.seed(codemieEntry(), {
        'reuse-id': {
          inferenceProvider: 'gateway',
          inferenceGatewayBaseUrl: 'http://127.0.0.1:61111',
          inferenceGatewayApiKey: 'old-key',
          inferenceGatewayAuthScheme: 'x-api-key',
        },
      });

      const result = await h.connect({ state: daemonState({ url: 'http://127.0.0.1:4002', gatewayKey: 'new-key' }) });

      const config = await h.readJson(result.configPath as string);
      expect(config.inferenceProvider).toBe('gateway');
      expect(config.inferenceGatewayBaseUrl).toBe('http://127.0.0.1:4002');
      expect(config.inferenceGatewayApiKey).toBe('new-key.claude-desktop');
      expect(config.inferenceGatewayAuthScheme).toBe('bearer');
    });

    it('removes every inferenceBedrock* key in the same rewrite and ends on the gateway provider (:1020)', async () => {
      await h.seed(codemieEntry(), {
        'reuse-id': {
          ...CODEMIE_MARKED,
          inferenceBedrockRegion: 'us-east-1',
          inferenceBedrockProfile: 'work',
          inferenceBedrockBearerToken: 'secret-token',
          unrelatedUserKey: 'kept',
        },
      });

      const result = await h.connect();

      const config = await h.readJson(result.configPath as string);
      expect(config.inferenceProvider).toBe('gateway');
      expect(Object.keys(config).filter((key) => key.startsWith('inferenceBedrock'))).toEqual([]);
      expect(config.unrelatedUserKey).toBe('kept');
    });

    it('drops a sign-in mode left by "Sign in with your organization" and pins the static gateway key (:1040)', async () => {
      await h.seed(codemieEntry('sso-left-over'), {
        'sso-left-over': {
          ...CODEMIE_MARKED,
          inferenceGatewayAuthScheme: 'sso',
          inferenceCredentialKind: 'interactive',
          inferenceGatewayOidc: { issuer: 'https://idp.example.com' },
          inferenceGatewayOidcAuthFlow: 'device-code',
          inferenceIdpOidc: { issuer: 'https://idp.example.com' },
          inferenceIdpAuthFlow: 'device-code',
          inferenceCredentialHelper: '/usr/local/bin/helper',
          inferenceCredentialHelperArgs: ['--x'],
          inferenceCredentialHelperWindows: 'C:\\helper.exe',
          inferenceCredentialHelperTtlSec: 300,
          inferenceCredentialHelperTimeoutSec: 10,
          inferenceCredentialHelperSilentRefreshEnabled: true,
          unrelatedUserKey: 'kept',
        },
      });

      const result = await h.connect();

      const config = await h.readJson(result.configPath as string);
      expect(result.configPath).toBe(join(h.libDir, 'sso-left-over.json'));
      expect(config.inferenceGatewayAuthScheme).toBe('bearer');
      expect(config.inferenceCredentialKind).toBe('static');
      for (const key of [
        'inferenceGatewayOidc', 'inferenceGatewayOidcAuthFlow', 'inferenceIdpOidc', 'inferenceIdpAuthFlow', 'inferenceCredentialHelper',
        'inferenceCredentialHelperArgs', 'inferenceCredentialHelperWindows', 'inferenceCredentialHelperTtlSec',
        'inferenceCredentialHelperTimeoutSec', 'inferenceCredentialHelperSilentRefreshEnabled',
      ]) {
        expect(config).not.toHaveProperty(key);
      }
      expect(config.unrelatedUserKey).toBe('kept');
    });

    it('while another profile is applied, writes the CodeMie profile, applies it and leaves the other byte-identical (:816)', async () => {
      const other = JSON.stringify({ inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://qa-gateway.example.com', inferenceGatewayApiKey: 'qa-key' }, null, 2);
      await h.seed(
        { appliedId: 'qa-other', entries: [{ id: 'codemie-c', name: 'CodeMie Proxy' }, { id: 'qa-other', name: 'QA Other Gateway' }], extra: 'keep' },
        {
          'codemie-c': { ...CODEMIE_MARKED, inferenceGatewayOidc: { issuer: 'https://idp.example.com' }, inferenceBedrockRegion: 'us-east-1', someUserPreference: 'keep-me' },
          'qa-other': other,
        }
      );

      const result = await h.connect();

      expect(result.switchedFrom).toBe('QA Other Gateway');
      const config = await h.readJson(join(h.libDir, 'codemie-c.json'));
      expect(config).toMatchObject({
        inferenceProvider: 'gateway', inferenceGatewayBaseUrl: LOCAL, inferenceGatewayApiKey: NAMED_KEY,
        inferenceGatewayAuthScheme: 'bearer', inferenceCredentialKind: 'static', modelDiscoveryEnabled: true, someUserPreference: 'keep-me',
      });
      expect(typeof config.coworkEgressAllowedHosts).toBe('string');
      expect(config).not.toHaveProperty('inferenceGatewayOidc');
      expect(config).not.toHaveProperty('inferenceBedrockRegion');
      expect(await readFile(join(h.libDir, 'qa-other.json'), 'utf-8')).toBe(other);
      expect(await h.readJson(h.metaPath)).toEqual({
        appliedId: 'codemie-c',
        entries: [{ id: 'codemie-c', name: 'CodeMie Proxy' }, { id: 'qa-other', name: 'QA Other Gateway' }],
        extra: 'keep',
      });
    });
  });

  describe('disconnect after connect', () => {
    const state = daemonState({ gatewayKey: DISCONNECT_KEY });

    it('removes the named key again on disconnect (:1012)', async () => {
      await h.connect({ state });
      await expect(readDesktopGatewayConfig(h.baseDir)).resolves.not.toBeNull();

      await removeDesktopConfig(h.baseDir, h.markerPath);

      await expect(readDesktopGatewayConfig(h.baseDir)).resolves.toBeNull();
    });

    it.skipIf(process.platform === 'win32')('after a disconnect over a linked applied entry, the next connect writes a new file (:1777)', async () => {
      const target = join(h.baseDir, 'dotfiles-desktop.json');
      await h.seed({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }, {});
      const loopback = JSON.stringify({ inferenceProvider: 'gateway', inferenceGatewayBaseUrl: LOCAL, inferenceGatewayApiKey: DISCONNECT_KEY });
      await writeFile(target, loopback, 'utf-8');
      await rm(join(h.libDir, 'a.json'), { force: true });
      await symlink(target, join(h.libDir, 'a.json'));
      await removeDesktopConfig(h.baseDir, h.markerPath);

      const result = await h.connect({ state });

      expect(result.configPath).not.toBe(join(h.libDir, 'a.json'));
      expect((await lstat(result.configPath as string)).isSymbolicLink()).toBe(false);
      expect((await h.readJson(result.configPath as string)).inferenceGatewayApiKey).toBe(`${DISCONNECT_KEY}.claude-desktop`);
      expect(JSON.parse(await readFile(target, 'utf-8'))).toEqual({});
    });
  });
});

describe('connectDesktop managed-MCP marker and lock (ported from writeDesktopConfig)', () => {
  const h = useConnectHarness();
  const STATE = daemonState({ gatewayKey: DISCONNECT_KEY });
  const connect = (org: unknown[] | null) => {
    h.fetchCatalog.mockResolvedValue(org);
    return h.connect({ state: STATE });
  };
  const serversOf = async (configPath: string): Promise<Record<string, any>[]> =>
    JSON.parse((await h.readJson(configPath)).managedMcpServers as string);
  const sampleOf = async (configPath: string): Promise<Record<string, any>[]> => (await serversOf(configPath)).filter((s) => s.name === 'sample');
  async function editServer(configPath: string, name: string, change: Record<string, unknown>): Promise<void> {
    const config = await h.readJson(configPath);
    const servers = JSON.parse(config.managedMcpServers as string) as Record<string, unknown>[];
    config.managedMcpServers = JSON.stringify(servers.map((s) => (s.name === name ? { ...s, ...change } : s)));
    await writeFile(configPath, JSON.stringify(config), 'utf-8');
  }
  const marked = (servers: unknown[]): Record<string, unknown> => ({ ...CODEMIE_MARKED, inferenceGatewayApiKey: `${DISCONNECT_KEY}.claude-desktop`, managedMcpServers: JSON.stringify(servers) });
  const writeMarker = async (content: unknown): Promise<void> => {
    await mkdir(join(h.root, '.codemie', 'proxy'), { recursive: true });
    await writeFile(h.markerPath, typeof content === 'string' ? content : JSON.stringify(content), 'utf-8');
  };

  // The orchestrator calls `removeDesktopConfig` only when no state record exists (with one it restores the user's
  // profile instead), so the legacy disconnect is reproduced the same way: record gone, then the in-place removal.
  const legacyDisconnect = async (): Promise<Awaited<ReturnType<typeof removeDesktopConfig>>> => {
    await rm(getDesktopStatePath(), { force: true });
    return removeDesktopConfig(h.baseDir, h.markerPath);
  };

  describe('marker state', () => {
    it('keeps the managed-state file under the codemie home, next to the lock (:1116)', async () => {
      expect(getManagedMcpStatePath()).toBe(h.markerPath);
    });

    it('treats a corrupt marker file as empty and still succeeds, writing valid state (:1120)', async () => {
      await h.seed({ appliedId: 'cm', entries: [{ id: 'cm', name: 'CodeMie Proxy' }] }, { cm: marked([]) });
      await writeMarker('not-json{{{');

      const result = await connect([{ name: 'sample', transport: 'http', url: SAMPLE.url, oauth: true }]);

      expect((await serversOf(result.configPath as string)).some((s) => s.name === 'sample')).toBe(true);
      expect((await h.records()).cm.managedNames).toContain('sample');
    });

    it('leaves the marker bytes unchanged and keeps the org entries when the fetch failed (:1135)', async () => {
      const first = await connect([SAMPLE]);
      const before = await readFile(h.markerPath, 'utf-8');

      await connect(null);

      expect((await serversOf(first.configPath as string)).some((s) => s.name === 'sample')).toBe(true);
      expect(await readFile(h.markerPath, 'utf-8')).toBe(before);
    });

    it('also writes the managed names at the top level, so an earlier CLI after a rollback can revoke them (:2857)', async () => {
      await connect([]);

      const state = await h.readJson(h.markerPath);
      const [record] = Object.values(state.configs as Record<string, MarkerRecord>);
      expect(state.managedNames).toEqual(record.managedNames);
      expect(state.managedNames).toContain('Notion');
    });

    it('records the config id of the entry it was written for, with fingerprints and no pending set (:2843)', async () => {
      const result = await connect([]);

      const records = await h.records();
      const [configId] = Object.keys(records);
      expect(Object.keys(records)).toHaveLength(1);
      expect((result.configPath as string).endsWith(`${configId}.json`)).toBe(true);
      expect(records[configId].managedNames).toContain('Notion');
      expect(typeof records[configId].fingerprints.notion).toBe('string');
      expect(records[configId].pendingFingerprints).toBeUndefined();
    });

    it('keeps a user server named like a server managed in another config, and the other config\'s record (:2868)', async () => {
      await h.seed(
        { appliedId: 'b', entries: [{ id: 'a', name: 'Old Profile' }, { id: 'b', name: 'CodeMie Proxy' }] },
        { a: {}, b: marked([OLD_SERVER]) }
      );
      await writeMarker({ configs: { a: { managedNames: ['oldserver'], fingerprints: {} } } });

      const result = await connect([]);

      expect(await serversOf(result.configPath as string)).toContainEqual(OLD_SERVER);
      const records = await h.records();
      expect(records.b.managedNames).toContain('Notion');
      expect(records.a.managedNames).toEqual(['oldserver']);
    });

    it('still revokes a server it managed in the same config (:2886)', async () => {
      await h.seed({ appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] }, { b: marked([OLD_SERVER]) });
      await writeMarker({ configs: { b: { managedNames: ['oldserver'], fingerprints: {} } } });

      const result = await connect([]);

      expect((await serversOf(result.configPath as string)).some((s) => s.name === 'oldserver')).toBe(false);
    });

    it('refreshes a managed server once on the first reconnect after an earlier CLI\'s state, then keeps later edits (:3377)', async () => {
      const first = await connect([SAMPLE]);
      const configPath = first.configPath as string;
      // the earlier CLI recorded the names alone, with no config id and no fingerprints
      await writeMarker({ managedNames: ['sample', 'Notion'] });
      await editServer(configPath, 'sample', { url: EDITED_URL });

      await connect([SAMPLE]);
      expect(await sampleOf(configPath)).toEqual([SAMPLE]);
      await editServer(configPath, 'sample', { url: EDITED_URL });
      await connect([SAMPLE]);

      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('journals the fingerprints about to be written next to the previous ones, before the profile is written (:3325)', async () => {
      await connect([SAMPLE]);
      const before = (await h.records());
      const [id] = Object.keys(before);
      let atProfileWrite: MarkerRecord | undefined;
      writes.onWrite = (path) => {
        if (atProfileWrite === undefined && path.endsWith(`${id}.json`)) atProfileWrite = JSON.parse(readFileSync(h.markerPath, 'utf-8')).configs[id];
      };

      await connect([sampleV(2)]);
      writes.onWrite = undefined;

      expect(atProfileWrite?.fingerprints).toEqual(before[id].fingerprints);
      expect(atProfileWrite?.pendingFingerprints?.sample).toMatch(/^[0-9a-f]{64}$/);
      expect(atProfileWrite?.pendingFingerprints?.sample).not.toBe(before[id].fingerprints.sample);
    });
  });

  describe('lock and pin', () => {
    it('two concurrent connects on an empty library register one CodeMie Proxy entry (:2954)', async () => {
      const [first, second] = await Promise.all([connect([]), connect([])]);

      const meta = await h.readJson(h.metaPath) as { appliedId: string; entries: { name: string }[] };
      expect(meta.entries).toHaveLength(1);
      expect(meta.entries[0].name).toBe('CodeMie Proxy');
      expect(first.configPath).toBe(second.configPath);
      expect(first.configPath).toBe(join(h.libDir, `${meta.appliedId}.json`));
      expect(existsSync(`${h.markerPath}.lock`)).toBe(false);
    });

    it('fails with a retry message when another codemie process holds the lock (:2999)', async () => {
      await mkdir(join(h.root, '.codemie', 'proxy'), { recursive: true });
      // a foreign live holder: this process's parent is alive and is not this process
      await writeFile(`${h.markerPath}.lock`, JSON.stringify({ pid: process.ppid }), 'utf-8');
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const pending = connect([]);
        const assertion = expect(pending).rejects.toThrow(/Another codemie connect or disconnect is changing.*run the command again/);
        await new Promise((resolve) => setTimeout(resolve, 100));
        vi.setSystemTime(Date.now() + 60_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a pinned target when an owned entry appeared meanwhile, and writes nothing (:2970)', async () => {
      await h.seed(
        { appliedId: 'qa', entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'qa', name: 'QA' }] },
        { c: marked([]), qa: { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://qa.example.com' } }
      );
      const before = await h.snapshotLibrary();

      const attempt = h.connect({ state: STATE, targetConfigPath: join(h.libDir, 'pinned-new.json') });

      await expect(attempt).rejects.toThrow(ConfigurationError);
      await expect(attempt).rejects.toThrow(/changed while connecting; run the command again/);
      expect(await h.snapshotLibrary()).toEqual(before);
      expect(existsSync(h.markerPath)).toBe(false);
    });
  });

  describe('user-edited managed servers across reconnects and disconnects', () => {
    it('keeps a managed server the user edited across reconnects (:3189)', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });

      await connect([SAMPLE]);
      await connect([SAMPLE]);

      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('updates an unedited managed server to a new catalog url (:3200)', async () => {
      const { configPath } = await connect([SAMPLE]);

      await connect([sampleV(2)]);

      expect(await sampleOf(configPath as string)).toEqual([sampleV(2)]);
    });

    it('does not take the source key Desktop re-stamps for an edit (:3210)', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath as string, 'sample', { source: 'user' });

      await connect([sampleV(2)]);

      expect((await sampleOf(configPath as string))[0]?.url).toBe(sampleV(2).url);
    });

    it('keeps the user-edited managed server and the added one on disconnect, and drops the unedited ones (:3219)', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });
      const added = { name: 'teamtools', url: 'https://tools.example.com/mcp', transport: 'http', oauth: false };
      const config = await h.readJson(configPath as string);
      config.managedMcpServers = JSON.stringify([...JSON.parse(config.managedMcpServers as string), added]);
      await writeFile(configPath as string, JSON.stringify(config), 'utf-8');

      const result = await legacyDisconnect();

      expect(result).toMatchObject({ removed: true, deletedConfigFile: false });
      expect(await serversOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }, added]);
    });

    it('keeps the edit across disconnect and reconnect (:3239)', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });

      await legacyDisconnect();
      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
      await connect([sampleV(2)]);

      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('retains only the baseline of the kept edit on disconnect, and removes the state when nothing is kept (:3251)', async () => {
      const { configPath } = await connect([SAMPLE]);
      const [configId] = Object.keys(await h.records());
      const baseline = (await h.records())[configId].fingerprints.sample;
      await editServer(configPath as string, 'sample', { url: EDITED_URL });

      await legacyDisconnect();

      expect(await h.records()).toEqual({ [configId]: { managedNames: [], fingerprints: { sample: baseline } } });

      await connect([SAMPLE]);
      await editServer(configPath as string, 'sample', { url: SAMPLE.url });
      await legacyDisconnect();
      expect(existsSync(h.markerPath)).toBe(false);
    });

    it('still updates a server the user never edited after a disconnect and reconnect (:3268)', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });

      await legacyDisconnect();
      await connect([SAMPLE, { ...OTHER, url: 'https://mcp.example.com/mcp/other-v2' }]);

      expect((await serversOf(configPath as string)).find((s) => s.name === 'other')?.url).toBe('https://mcp.example.com/mcp/other-v2');
      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('keeps the edit when the catalog drops the server and later brings it back with another url (:3280)', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });

      await connect([OTHER]);
      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
      await connect([OTHER]);
      await connect([OTHER, sampleV(2)]);

      expect(await sampleOf(configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('lets a reintroduced server replace the entry once the user reverted the edit (:3292)', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath as string, 'sample', { url: EDITED_URL });
      await connect([OTHER]);
      await editServer(configPath as string, 'sample', { url: SAMPLE.url });
      await connect([OTHER]);

      await connect([OTHER, sampleV(2)]);

      expect(await sampleOf(configPath as string)).toEqual([sampleV(2)]);
    });

    it('removes a dropped server the user never edited, and its baseline (:3304)', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);

      await connect([OTHER]);

      expect(await sampleOf(configPath as string)).toEqual([]);
      const [record] = Object.values(await h.records());
      expect(record.fingerprints).not.toHaveProperty('sample');
    });

    describe('after an interrupted connect', () => {
      afterEach(() => {
        renameFault.target = undefined;
        renameFault.skip = 0;
      });
      // The journal marker goes through, the final commit does not.
      const crashBeforeCommit = async (org: unknown[]): Promise<void> => {
        renameFault.target = h.markerPath;
        renameFault.skip = 1;
        await expect(connect(org)).rejects.toThrow('injected');
      };
      const v2 = (e: typeof SAMPLE): typeof SAMPLE => ({ ...e, url: `${e.url}-v2` });

      it('updates a server the interrupted run already rewrote, and still keeps a genuine edit (:3338)', async () => {
        const { configPath } = await connect([SAMPLE, OTHER]);
        await editServer(configPath as string, 'other', { url: EDITED_URL });

        await crashBeforeCommit([v2(SAMPLE), v2(OTHER)]);
        expect(await sampleOf(configPath as string)).toEqual([v2(SAMPLE)]);
        await connect([sampleV(3), v2(OTHER)]);

        expect(await sampleOf(configPath as string)).toEqual([sampleV(3)]);
        expect((await serversOf(configPath as string)).filter((s) => s.name === 'other')).toEqual([{ ...OTHER, url: EDITED_URL }]);
        expect((await h.records())[Object.keys(await h.records())[0]].pendingFingerprints).toBeUndefined();
      });

      it('updates a server the interrupted run never got to rewrite (:3352)', async () => {
        const { configPath } = await connect([SAMPLE]);
        renameFault.target = h.markerPath;
        renameFault.skip = 0; // not even the journal marker lands
        await expect(connect([sampleV(2)])).rejects.toThrow('injected');

        await connect([sampleV(3)]);

        expect(await sampleOf(configPath as string)).toEqual([sampleV(3)]);
      });

      it('survives two interrupted runs in a row (:3364)', async () => {
        const { configPath } = await connect([SAMPLE]);

        await crashBeforeCommit([sampleV(2)]);
        await crashBeforeCommit([sampleV(3)]);
        await connect([sampleV(4)]);

        expect(await sampleOf(configPath as string)).toEqual([sampleV(4)]);
      });
    });

    describe('with two CodeMie profiles', () => {
      // Desktop applies one of them at a time; the live path picks the recorded profile first, so the record is dropped
      // between connects to reach each profile, the way a record lost to an earlier CLI would.
      const twoConfigs = async (applied: string): Promise<void> => {
        await h.seed(
          { appliedId: applied, entries: [{ id: 'a', name: 'CodeMie Proxy' }, { id: 'b', name: 'CodeMie Proxy' }] },
          { a: marked([]), b: marked([]) }
        );
      };
      const apply = async (id: string): Promise<void> => {
        const meta = await h.readJson(h.metaPath);
        await writeFile(h.metaPath, JSON.stringify({ ...meta, appliedId: id }), 'utf-8');
        await rm(getDesktopStatePath(), { force: true });
      };

      it('keeps the baseline of each profile while the other one is connected (:3405)', async () => {
        await twoConfigs('a');
        const a = await connect([SAMPLE]);
        await editServer(a.configPath as string, 'sample', { url: EDITED_URL });

        await apply('b');
        const b = await connect([SAMPLE]);
        expect((b.configPath as string).endsWith('b.json')).toBe(true);
        await apply('a');
        await connect([SAMPLE]);

        expect(await sampleOf(a.configPath as string)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
        expect(Object.keys(await h.records()).sort()).toEqual(['a', 'b']);
      });

      it('keeps the record of the other profile when one is disconnected (:3420)', async () => {
        await twoConfigs('a');
        await connect([SAMPLE]);
        await apply('b');
        await connect([SAMPLE]);

        await legacyDisconnect();

        expect(Object.keys(await h.records())).toEqual(['a']);
      });
    });
  });
});
