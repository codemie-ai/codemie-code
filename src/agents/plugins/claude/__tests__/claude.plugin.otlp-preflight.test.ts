/**
 * Tests for the Claude plugin's pre-spawn OTLP endpoint refresh (EPMCDME-16647 QA fix).
 *
 * `beforeRun` must refresh `~/.claude/settings.json`'s OTLP endpoint via the existing
 * `ensureOtlpProxy(this.metadata.name)` primitive before Claude Code's own process starts,
 * not only during its `SessionStart` hook — but only when CodeMie already owns that
 * endpoint (an unconnected launch must never start the proxy daemon as a side effect),
 * and a failure there must never block the launch. `this.metadata.name` (not the OTLP
 * adapter's own 'claude-code-otlp' name) must be passed through so a claude-acp launch
 * is attributed as 'claude-acp', not 'claude'.
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('fs/promises');
vi.mock('fs');

const isClaudeCodeOtlpConnectedMock = vi.hoisted(() => vi.fn());
const ensureOtlpProxyMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../cli/commands/proxy/connectors/claude-code-otlp-endpoint.js', () => ({
  isClaudeCodeOtlpConnected: isClaudeCodeOtlpConnectedMock,
}));

vi.mock('../../../../cli/commands/proxy/otlp-cold-start.js', () => ({
  ensureOtlpProxy: ensureOtlpProxyMock,
}));

const localLauncherMock = vi.hoisted(() => vi.fn());
const resolveCollectionMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../cli/commands/shared/analytics-collection/resolve.js', () => ({
  resolveCollection: resolveCollectionMock,
}));

const healMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../cli/commands/proxy/connectors/claude-code-otlp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../cli/commands/proxy/connectors/claude-code-otlp.js')>();
  return {
    healClaudeSettingsHooks: healMock,
    CODEMIE_ENV_FIXED_VALUES: actual.CODEMIE_ENV_FIXED_VALUES,
    isOwnedLocalDaemonOtlpEnv: actual.isOwnedLocalDaemonOtlpEnv,
  };
});

const readSettingsEnvMock = vi.hoisted(() => vi.fn());
const readManagedSettingsEnvMock = vi.hoisted(() => vi.fn());

vi.mock('@/agents/core/claude-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/agents/core/claude-settings.js')>()),
  readSettingsEnv: readSettingsEnvMock,
  readManagedSettingsEnv: readManagedSettingsEnvMock,
}));

vi.mock('../claude.models.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../claude.models.js')>();
  return { ...actual, buildModelPickerOptions: vi.fn(actual.buildModelPickerOptions) };
});

import * as fs from 'fs';
import { join } from 'path';
import * as fsPromises from 'fs/promises';
import { ClaudePluginMetadata } from '../claude.plugin.js';
import { CODEMIE_ENV_FIXED_VALUES } from '../../../../cli/commands/proxy/connectors/claude-code-otlp.js';
import { settingsLayerPaths } from '@/agents/core/claude-settings.js';
import { buildModelPickerOptions } from '../claude.models.js';

describe('ClaudePluginMetadata.lifecycle.beforeRun — pre-spawn OTLP endpoint refresh', () => {
  let launchEnv: Record<string, string> = {};
  let userSettingsValues: Record<string, string> = {};
  let managedSettingsValues: Record<string, string> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    resolveCollectionMock.mockResolvedValue({ launcher: ensureOtlpProxyMock });
    launchEnv = {};
    userSettingsValues = {};
    managedSettingsValues = {};
    readSettingsEnvMock.mockImplementation(async (files: string[]) => {
      if (JSON.stringify(files) === JSON.stringify([settingsLayerPaths(process.cwd(), launchEnv)[0]])) {
        return userSettingsValues;
      }
      throw new Error(`readSettingsEnv called with unexpected paths: ${JSON.stringify(files)}`);
    });
    readManagedSettingsEnvMock.mockImplementation(async () => managedSettingsValues);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Mirrors the real call shape: lifecycle-helpers.ts's executeBeforeRun() does
  // `hook.call(context, env, config)`, binding `this` to the launching adapter
  // instance — never to ClaudePluginMetadata.lifecycle itself.
  async function runBeforeRun(
    env: Record<string, string> = {},
    agentName: string = 'claude'
  ): Promise<Record<string, string>> {
    launchEnv = { ...env };
    await ClaudePluginMetadata.lifecycle?.beforeRun?.call(
      { metadata: { name: agentName } } as never,
      env as never,
      {} as never
    );
    return env;
  }

  it('refreshes the OTLP endpoint before spawn when already connected', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    ensureOtlpProxyMock.mockResolvedValue(undefined);

    await runBeforeRun();

    expect(ensureOtlpProxyMock).toHaveBeenCalledTimes(1);
    expect(ensureOtlpProxyMock).toHaveBeenCalledWith('claude');
  });

  it('attributes a claude-acp launch as claude-acp, not claude-code-otlp or claude', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    ensureOtlpProxyMock.mockResolvedValue(undefined);

    await runBeforeRun({}, 'claude-acp');

    expect(ensureOtlpProxyMock).toHaveBeenCalledWith('claude-acp');
  });

  it('asks a local collection for its launcher and never starts the backend cold-start', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    localLauncherMock.mockResolvedValue(undefined);
    resolveCollectionMock.mockResolvedValue({ launcher: localLauncherMock });

    await runBeforeRun({}, 'claude-acp');

    expect(localLauncherMock).toHaveBeenCalledTimes(1);
    expect(localLauncherMock).toHaveBeenCalledWith('claude-acp');
    expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
  });

  it('never starts the proxy daemon when not connected', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

    await runBeforeRun();

    expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
  });

  it('does not throw and still returns the env when the refresh fails', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    ensureOtlpProxyMock.mockRejectedValue(new Error('daemon failed to start'));

    const env = await runBeforeRun({ FOO: 'bar' });

    expect(env.FOO).toBe('bar');
  });

  it('heals stale hook paths before ensureOtlpProxy when connected', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    ensureOtlpProxyMock.mockResolvedValue(undefined);
    healMock.mockResolvedValue(true);

    await runBeforeRun();

    expect(healMock).toHaveBeenCalledTimes(1);
    expect(healMock.mock.invocationCallOrder[0]).toBeLessThan(ensureOtlpProxyMock.mock.invocationCallOrder[0]);
  });

  it('never touches settings.json hooks when OTLP is not connected', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

    await runBeforeRun();

    expect(healMock).not.toHaveBeenCalled();
  });

  it('still refreshes the endpoint and returns env when the heal rejects', async () => {
    isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
    ensureOtlpProxyMock.mockResolvedValue(undefined);
    healMock.mockRejectedValue(new Error('disk gone'));

    const env = await runBeforeRun({ FOO: 'bar' });

    expect(env.FOO).toBe('bar');
    expect(ensureOtlpProxyMock).toHaveBeenCalledTimes(1);
  });

  describe('session-proxy launch (CODEMIE_SESSION_ANALYTICS_URL + KEY present)', () => {
    const SESSION_URL = 'http://127.0.0.1:47003';
    const sessionEnv = (): Record<string, string> => ({
      CODEMIE_SESSION_ANALYTICS_URL: SESSION_URL,
      CODEMIE_SESSION_ANALYTICS_KEY: 'test-key',
    });

    function settingsFileWrite(path: string): [unknown, unknown, unknown] | undefined {
      return vi.mocked(fs.writeFileSync).mock.calls.find((call) => call[0] === path) as
        | [unknown, unknown, unknown]
        | undefined;
    }

    it('SSO launch sets the four OTel values by the Task 1 mechanism and leaves user settings untouched', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);

      const env = await runBeforeRun(sessionEnv());

      const settingsPath = env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS;
      expect(settingsPath).toEqual(expect.any(String));
      const write = settingsFileWrite(settingsPath);
      expect(write).toBeDefined();
      const settings = JSON.parse(String(write?.[1])) as { env: Record<string, string> };
      expect(settings.env).toEqual({
        ...CODEMIE_ENV_FIXED_VALUES,
        OTEL_EXPORTER_OTLP_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp`,
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/logs`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/metrics`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/traces`,
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer test-key',
      });
      // The key reaches the per-launch file only, never the process env handed to Claude Code.
      expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      // ~/.claude/settings.json is neither written nor healed nor refreshed.
      const writtenPaths = [
        ...vi.mocked(fs.writeFileSync).mock.calls.map((call) => String(call[0])),
        ...vi.mocked(fsPromises.writeFile).mock.calls.map((call) => String(call[0])),
      ];
      expect(writtenPaths.some((path) => path.endsWith('settings.json'))).toBe(false);
      expect(healMock).not.toHaveBeenCalled();
      expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
    });

    it('settings file env carries every key of the connector fixed set with the connector values (exporters included)', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

      const env = await runBeforeRun(sessionEnv());

      const settings = JSON.parse(String(settingsFileWrite(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS)?.[1])) as {
        env: Record<string, string>;
      };
      expect(Object.keys(CODEMIE_ENV_FIXED_VALUES)).toEqual(
        expect.arrayContaining(['OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER', 'OTEL_TRACES_EXPORTER'])
      );
      for (const [key, value] of Object.entries(CODEMIE_ENV_FIXED_VALUES)) {
        expect(settings.env[key]).toBe(value);
      }
    });

    it('settings file carrying the key is created 0600 with exclusive create', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

      const env = await runBeforeRun(sessionEnv());

      const write = settingsFileWrite(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS);
      expect(write?.[2]).toMatchObject({ mode: 0o600, flag: 'wx' });
    });

    it('pre-spawn daemon block runs only for launches without a session proxy', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
      ensureOtlpProxyMock.mockResolvedValue(undefined);

      await runBeforeRun({});
      expect(healMock).toHaveBeenCalledTimes(1);
      expect(ensureOtlpProxyMock).toHaveBeenCalledTimes(1);

      vi.clearAllMocks();
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);

      const env = await runBeforeRun(sessionEnv());
      expect(healMock).not.toHaveBeenCalled();
      expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBe('test-key');
    });

    it('a JWT launch (the off marker) runs no heal and starts no daemon on a connected home (CR-014)', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
      ensureOtlpProxyMock.mockResolvedValue(undefined);

      await runBeforeRun({ CODEMIE_SESSION_ANALYTICS_OFF: 'jwt' });

      expect(healMock).not.toHaveBeenCalled();
      expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
    });

    it('a JWT launch turns Claude Code\'s own OTel export off through the per-launch settings file (CR-012)', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);

      const env = await runBeforeRun({ CODEMIE_SESSION_ANALYTICS_OFF: 'jwt' });

      const write = settingsFileWrite(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS);
      expect(write).toBeDefined();
      const settings = JSON.parse(String(write?.[1])) as { env: Record<string, string> };
      expect(settings.env).toEqual({
        CLAUDE_CODE_ENABLE_TELEMETRY: '0',
        OTEL_LOGS_EXPORTER: 'none',
        OTEL_METRICS_EXPORTER: 'none',
        OTEL_TRACES_EXPORTER: 'none',
      });
      expect(String(write?.[1])).not.toContain('OTEL_EXPORTER_OTLP_HEADERS');
    });

    it('confirms the marked hook entry only for a claude launch whose plugin is loaded (CR-016)', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);
      const markedHooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp --source plugin' }] }] } });
      vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) =>
        String(path).endsWith(join('hooks', 'hooks.json')) ? markedHooks : '') as typeof fs.readFileSync);

      const loaded = await runBeforeRun({ ...sessionEnv(), CODEMIE_CLAUDE_EXTENSION_DIR: '/tmp/codemie-claude-plugin' });
      expect(loaded.CODEMIE_SESSION_ANALYTICS_HOOKS).toBe('claude-code-otlp');

      const notLoaded = await runBeforeRun(sessionEnv());
      expect(notLoaded.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();

      const acp = await runBeforeRun({ ...sessionEnv(), CODEMIE_CLAUDE_EXTENSION_DIR: '/tmp/codemie-claude-plugin' }, 'claude-acp');
      expect(acp.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();

      const noProxy = await runBeforeRun({ CODEMIE_CLAUDE_EXTENSION_DIR: '/tmp/codemie-claude-plugin' });
      expect(noProxy.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();
    });

    it('leaves the connector entries sending when the installed plugin predates the marked entry (same plugin version)', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);
      const olderHooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'codemie hook' }] }] } });
      vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) =>
        String(path).endsWith(join('hooks', 'hooks.json')) ? olderHooks : '') as typeof fs.readFileSync);

      const env = await runBeforeRun({ ...sessionEnv(), CODEMIE_CLAUDE_EXTENSION_DIR: '/tmp/codemie-claude-plugin' });
      expect(env.CODEMIE_SESSION_ANALYTICS_HOOKS).toBeUndefined();
    });

    it('writes no settings file carrying a key for a launch without a session proxy', async () => {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

      await runBeforeRun({});

      const contents = vi.mocked(fs.writeFileSync).mock.calls.map((call) => String(call[1]));
      expect(contents.some((content) => content.includes('OTEL_EXPORTER_OTLP_HEADERS'))).toBe(false);
    });

    describe("a collector the user set", () => {
      const COLLECTOR = {
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c.example:4318',
      };
      const CODEMIE_PAIR = {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer k',
      };
      const SESSION_PROXY_ENV = {
        ...CODEMIE_ENV_FIXED_VALUES,
        OTEL_EXPORTER_OTLP_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp`,
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/logs`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/metrics`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${SESSION_URL}/v1/analytics/otlp/v1/traces`,
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer test-key',
      };
      const jwtEnv = (): Record<string, string> => ({ CODEMIE_SESSION_ANALYTICS_OFF: 'jwt' });

      function expectNoEnvWritten(env: Record<string, string>): void {
        const contents = vi.mocked(fs.writeFileSync).mock.calls.map((call) => String(call[1]));
        const withEnv = contents.filter((content) => {
          try {
            return 'env' in (JSON.parse(content) as Record<string, unknown>);
          } catch {
            return false;
          }
        });
        expect(withEnv).toEqual([]);
        expect(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS).toBeUndefined();
      }

      function writtenEnv(env: Record<string, string>): unknown {
        const write = settingsFileWrite(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS);
        expect(write).toBeDefined();
        return (JSON.parse(String(write?.[1])) as { env?: unknown }).env;
      }

      it('SSO, the collector in the env: no env written and the connection is not asked', async () => {
        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR });

        expectNoEnvWritten(env);
        expect(isClaudeCodeOtlpConnectedMock).not.toHaveBeenCalled();
      });

      it('SSO, the collector in the env: the hook marker still follows the session proxy', async () => {
        isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);
        const markedHooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp --source plugin' }] }] } });
        vi.mocked(fs.readFileSync).mockImplementation(((path: fs.PathOrFileDescriptor) =>
          String(path).endsWith(join('hooks', 'hooks.json')) ? markedHooks : '') as typeof fs.readFileSync);

        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR, CODEMIE_CLAUDE_EXTENSION_DIR: '/tmp/codemie-claude-plugin' });

        expect(env.CODEMIE_SESSION_ANALYTICS_HOOKS).toBe('claude-code-otlp');
      });

      it('SSO, the collector in the env, a model catalog: the file holds the picker, no env, created 0600 exclusively', async () => {
        vi.mocked(buildModelPickerOptions).mockResolvedValueOnce([{ model: 'claude-sonnet-4-6', label: 'Sonnet' }]);

        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR });

        const write = settingsFileWrite(env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS);
        expect(write).toBeDefined();
        const settings = JSON.parse(String(write?.[1])) as Record<string, unknown>;
        expect(settings.modelPicker).toEqual({
          options: [{ model: 'claude-sonnet-4-6', label: 'Sonnet' }],
          replaceBuiltInOptions: true,
        });
        expect(settings.env).toBeUndefined();
        expect(write?.[2]).toMatchObject({ mode: 0o600, flag: 'wx' });
      });

      it('SSO, the collector only in the settings: no env written', async () => {
        userSettingsValues = COLLECTOR;

        expectNoEnvWritten(await runBeforeRun(sessionEnv()));
      });

      it('SSO, the switch in the env and the exporter and endpoint only in the settings: no env written', async () => {
        userSettingsValues = {
          OTEL_LOGS_EXPORTER: 'otlp',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c.example:4318',
        };

        expectNoEnvWritten(await runBeforeRun({ ...sessionEnv(), CLAUDE_CODE_ENABLE_TELEMETRY: '1' }));
      });

      it("SSO, the collector in the env, the settings' switch 0: the settings win and the session proxy's env is written", async () => {
        userSettingsValues = { CLAUDE_CODE_ENABLE_TELEMETRY: '0' };

        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR });

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it("SSO, a signal's own protocol in the env and no collector: the written env names the session proxy's protocol for it", async () => {
        const env = await runBeforeRun({ ...sessionEnv(), OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'grpc' });

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it("SSO, the switch and the endpoint but no exporter: the session proxy's env is written", async () => {
        const env = await runBeforeRun({
          ...sessionEnv(),
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c.example:4318',
        });

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it('SSO, the switch, the exporter and an http/protobuf protocol with no endpoint: no env written', async () => {
        const env = await runBeforeRun({
          ...sessionEnv(),
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_LOGS_EXPORTER: 'otlp',
          OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
        });

        expectNoEnvWritten(env);
      });

      it('JWT, the collector in the env: no env written (the export is not turned off)', async () => {
        expectNoEnvWritten(await runBeforeRun({ ...jwtEnv(), ...COLLECTOR }));
      });

      it("a connected machine (CodeMie's pair in the settings), SSO: the session proxy's env is written, nothing else runs", async () => {
        userSettingsValues = {
          ...CODEMIE_PAIR,
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_LOGS_EXPORTER: 'otlp',
          OTEL_METRICS_EXPORTER: 'otlp',
          OTEL_TRACES_EXPORTER: 'otlp',
        };
        const consoleSpies = (['log', 'error', 'warn', 'info'] as const).map((name) =>
          vi.spyOn(console, name).mockImplementation(() => {})
        );
        const { logger } = await import('@/utils/logger.js');
        const noticeSpy = vi.spyOn(logger, 'notice');

        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR });

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
        expect(healMock).not.toHaveBeenCalled();
        expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
        for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
        expect(noticeSpy).not.toHaveBeenCalled();
      });

      it("a connected machine (CodeMie's pair in the settings), JWT: the export is turned off", async () => {
        userSettingsValues = {
          ...CODEMIE_PAIR,
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_LOGS_EXPORTER: 'otlp',
          OTEL_METRICS_EXPORTER: 'otlp',
          OTEL_TRACES_EXPORTER: 'otlp',
        };

        const env = await runBeforeRun({ ...jwtEnv(), ...COLLECTOR });

        expect(writtenEnv(env)).toEqual({
          CLAUDE_CODE_ENABLE_TELEMETRY: '0',
          OTEL_LOGS_EXPORTER: 'none',
          OTEL_METRICS_EXPORTER: 'none',
          OTEL_TRACES_EXPORTER: 'none',
        });
      });

      it('SSO, no collector: reads the user layer and the managed settings only', async () => {
        const given = sessionEnv();

        const env = await runBeforeRun(given);

        const userLayer = settingsLayerPaths(process.cwd(), given);
        expect(readSettingsEnvMock.mock.calls).toEqual([[[userLayer[0]]]]);
        expect(readManagedSettingsEnvMock).toHaveBeenCalledTimes(1);
        const readPaths = readSettingsEnvMock.mock.calls.flatMap((call) => call[0] as string[]);
        for (const projectOrLocal of userLayer.slice(1, 3)) expect(readPaths).not.toContain(projectOrLocal);
        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it("SSO, the collector in the env, CodeMie's pair in the user settings and an endpoint in the managed settings: the session proxy's env is written", async () => {
        userSettingsValues = { ...CODEMIE_PAIR };
        managedSettingsValues = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://m.example:4318' };

        const env = await runBeforeRun({ ...sessionEnv(), ...COLLECTOR });

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it('SSO, the collector only in the managed settings: no env written', async () => {
        managedSettingsValues = { ...COLLECTOR, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://m.example:4318' };

        expectNoEnvWritten(await runBeforeRun(sessionEnv()));
      });

      it("SSO, the collector in the user settings, the managed settings' switch 0: the managed settings win and the session proxy's env is written", async () => {
        userSettingsValues = COLLECTOR;
        managedSettingsValues = { CLAUDE_CODE_ENABLE_TELEMETRY: '0' };

        const env = await runBeforeRun(sessionEnv());

        expect(writtenEnv(env)).toEqual(SESSION_PROXY_ENV);
      });

      it('a launch with neither a session proxy nor the JWT marker on a connected home reads no settings and refreshes the endpoint', async () => {
        isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
        ensureOtlpProxyMock.mockResolvedValue(undefined);

        await runBeforeRun({ ...COLLECTOR });

        expect(readSettingsEnvMock).not.toHaveBeenCalled();
        expect(readManagedSettingsEnvMock).not.toHaveBeenCalled();
        expect(ensureOtlpProxyMock).toHaveBeenCalledTimes(1);
        expect(ensureOtlpProxyMock).toHaveBeenCalledWith('claude');
      });

      it('a launch with neither a session proxy nor the JWT marker on an unconnected home reads no settings and starts no daemon', async () => {
        isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);

        await runBeforeRun({ ...COLLECTOR });

        expect(readSettingsEnvMock).not.toHaveBeenCalled();
        expect(readManagedSettingsEnvMock).not.toHaveBeenCalled();
        expect(ensureOtlpProxyMock).not.toHaveBeenCalled();
      });

      it('CLAUDE_CONFIG_DIR names the user layer that is read', async () => {
        await runBeforeRun({ ...sessionEnv(), CLAUDE_CONFIG_DIR: '/x/cfg' });

        expect(readSettingsEnvMock.mock.calls[0][0]).toEqual([join('/x/cfg', 'settings.json')]);
      });

      it('SSO, the collector in the env: one debug line holding no value of the env, nothing printed', async () => {
        const consoleSpies = (['log', 'error', 'warn', 'info'] as const).map((name) =>
          vi.spyOn(console, name).mockImplementation(() => {})
        );
        const { logger } = await import('@/utils/logger.js');
        const noticeSpy = vi.spyOn(logger, 'notice');
        const debugSpy = vi.spyOn(logger, 'debug');
        const given = { ...sessionEnv(), ...COLLECTOR };

        await runBeforeRun({ ...given });

        for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
        expect(noticeSpy).not.toHaveBeenCalled();
        const serialized = debugSpy.mock.calls.map((call) => JSON.stringify(call));
        expect(serialized.some((args) => args.includes('c.example'))).toBe(false);
        const collectorLines = serialized.filter((args) => args.includes('collector'));
        expect(collectorLines).toHaveLength(1);
        for (const value of Object.values(given)) expect(collectorLines[0]).not.toContain(value);
      });

      const inherited = { CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS: '/tmp/parent.json' };

      it('a path inherited from an enclosing launch is emptied when the user collector leaves no file to write', async () => {
        const left = await runBeforeRun({ ...inherited, ...sessionEnv(), ...COLLECTOR });
        expect(left.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS).toBe('');
      });

      it("a path inherited from an enclosing launch is replaced by this launch's own file", async () => {
        const own = await runBeforeRun({ ...inherited, ...sessionEnv() });
        expect(own.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS).not.toBe('/tmp/parent.json');
        expect(writtenEnv(own)).toEqual(SESSION_PROXY_ENV);
      });

      it('a path inherited from an enclosing launch is emptied for a launch without a session proxy', async () => {
        isClaudeCodeOtlpConnectedMock.mockResolvedValue(false);
        const noProxy = await runBeforeRun({ ...inherited });
        expect(noProxy.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS).toBe('');
      });
    });
  });

  it('does not stall the launch when the refresh never settles', async () => {
    vi.useFakeTimers();
    try {
      isClaudeCodeOtlpConnectedMock.mockResolvedValue(true);
      ensureOtlpProxyMock.mockImplementation(() => new Promise(() => {})); // never settles

      const pending = runBeforeRun({ FOO: 'bar' });
      await vi.advanceTimersByTimeAsync(10_000);
      const env = await pending;

      expect(env.FOO).toBe('bar');
    } finally {
      vi.useRealTimers();
    }
  });
});
