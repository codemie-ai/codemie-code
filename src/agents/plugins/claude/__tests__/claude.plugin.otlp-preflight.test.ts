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
  };
});

import * as fs from 'fs';
import { join } from 'path';
import * as fsPromises from 'fs/promises';
import { ClaudePluginMetadata } from '../claude.plugin.js';
import { CODEMIE_ENV_FIXED_VALUES } from '../../../../cli/commands/proxy/connectors/claude-code-otlp.js';

describe('ClaudePluginMetadata.lifecycle.beforeRun — pre-spawn OTLP endpoint refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveCollectionMock.mockResolvedValue({ launcher: ensureOtlpProxyMock });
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
