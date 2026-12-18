/**
 * The CodeMie profile around `connectDesktop`, ported from the removed `writeDesktopConfig` tests (the old line is in
 * each title)
 * @group unit
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { lstat, readFile, rm, symlink, writeFile } from 'node:fs/promises';

import { isDesktopPointedAtLocalProxy, readDesktopGatewayConfig } from '@/telemetry/clients/claude-desktop/claude-desktop.gateway.js';
import { removeDesktopConfig } from '../desktop.js';
import { CODEMIE_MARKED, GATEWAY_KEY, daemonState, useConnectHarness } from './desktop-connect.harness.js';

const NAMED_KEY = `${GATEWAY_KEY}.claude-desktop`;
const LOCAL = 'http://127.0.0.1:4001';
// Disconnect reads the daemon key from the state file, which these tests do not write: the default key.
const DISCONNECT_KEY = 'codemie-proxy';
const UUID = /^[0-9a-f-]{36}$/;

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
