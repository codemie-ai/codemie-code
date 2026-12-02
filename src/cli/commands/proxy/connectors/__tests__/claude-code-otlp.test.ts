// src/cli/commands/proxy/connectors/__tests__/claude-code-otlp.test.ts

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { chmod, lstat, mkdtemp, mkdir, writeFile, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CODEMIE_COMMAND_MARKER,
  CODEMIE_ENV_KEYS,
  CODEMIE_HOOK_TIMEOUT_SECONDS,
  CODEMIE_POST_COMPACT_HOOK_TIMEOUT_SECONDS,
  CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE,
  CODEMIE_USER_PROMPT_HOOK_TIMEOUT_SECONDS,
  HOOK_EVENTS,
  SETTINGS_BACKUP_SUFFIX,
  isClaudeCodeOtlpOnProtobuf,
  writeClaudeCodeOtlpConfig,
  removeClaudeCodeOtlpConfig,
  hasClaudeCodeOtlpEntries,
  hasClaudeCodeOtlpHooks,
} from '../claude-code-otlp.js';
import {
  checkClaudeCodeOtlpEndpoint,
  isClaudeCodeOtlpConnected,
  readConfiguredOtlpPort,
  refreshClaudeCodeOtlpEndpoint,
} from '../claude-code-otlp-endpoint.js';
import { readState } from '../../daemon-manager.js';
import { CODEMIE_ANALYTICS_PROJECT_FILTER_ENV } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { resolveProjectRoot } from '@/utils/project-root.js';
import { resolveHomeDir, getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { ClaudeCodeSettingsConflictError, ConfigurationError } from '@/utils/errors.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  // `unlink` wrapped (not replaced) so a test can simulate one EPERM-style
  // failure via mockRejectedValueOnce; vi.spyOn can't do this directly —
  // ESM module namespaces aren't spy-able ("module namespace is not
  // configurable").
  return { ...actual, unlink: vi.fn(actual.unlink), readFile: vi.fn(actual.readFile) };
});

vi.mock('../../daemon-manager.js', () => ({
  readState: vi.fn(),
}));

// The host's real codemie path must not leak into the written commands.
const resolveCodemieBinaryMock = vi.hoisted(() => vi.fn(async () => 'codemie'));
vi.mock('@/utils/hook-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/hook-command.js')>()),
  resolveCodemieBinary: resolveCodemieBinaryMock,
}));

vi.mock('@/utils/project-root.js', () => ({
  resolveProjectRoot: vi.fn(),
}));

vi.mock('@/utils/paths.js', () => ({
  resolveHomeDir: vi.fn(),
  getCodemiePath: vi.fn(),
}));

vi.mock('@/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@/utils/security.js', () => ({
  sanitizeLogArgs: vi.fn((obj: unknown) => [obj]),
}));

const mockState = { url: 'http://127.0.0.1:41999', gatewayKey: 'test-gateway-key-123' };

function buildExpectedEnv(state: { url: string; gatewayKey: string }) {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_EXPORTER_OTLP_ENDPOINT: `${state.url}/v1/analytics/otlp`,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${state.gatewayKey}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_LOG_TOOL_DETAILS: '1',
  };
}

/** `eventName` defaults to '' (never `'PostCompact'`) so every existing single-event call site
 *  keeps getting the standard, synchronous entry unchanged. */
function codemieHookGroup(eventName: string = '') {
  const isPostCompact = eventName === 'PostCompact';
  return {
    matcher: '',
    hooks: [
      {
        type: 'command',
        command: `codemie ${CODEMIE_COMMAND_MARKER}`,
        timeout: isPostCompact
          ? CODEMIE_POST_COMPACT_HOOK_TIMEOUT_SECONDS
          : eventName === 'UserPromptSubmit'
            ? CODEMIE_USER_PROMPT_HOOK_TIMEOUT_SECONDS
            : CODEMIE_HOOK_TIMEOUT_SECONDS,
        ...(isPostCompact ? { async: true } : {}),
        ...(eventName === 'UserPromptSubmit' ? { statusMessage: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE } : {}),
      },
    ],
  };
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, 'utf-8'));
}

async function readRaw(path: string): Promise<string> {
  return readFile(path, 'utf-8');
}

describe('claude-code-otlp connector', () => {
  let projectDir: string;
  let homeDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'codemie-otlp-project-'));
    homeDir = await mkdtemp(join(tmpdir(), 'codemie-otlp-home-'));

    vi.mocked(resolveProjectRoot).mockReturnValue(projectDir);
    vi.mocked(resolveHomeDir).mockReturnValue(homeDir);
    vi.mocked(getCodemiePath).mockImplementation((...paths: string[]) => join(homeDir, '.codemie', ...paths));
    vi.mocked(readState).mockResolvedValue(mockState as any);
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await rm(projectDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  describe('writeClaudeCodeOtlpConfig', () => {
    describe('happy paths', () => {
      it('writes codemie hooks with the resolved absolute path, not a bare codemie (EPMCDME-15907)', async () => {
        resolveCodemieBinaryMock.mockResolvedValueOnce('C:/bin/codemie.cmd');

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        const commands = Object.values(settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
          .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
        expect(commands.length).toBeGreaterThan(0);
        for (const c of commands) expect(c).toContain('C:/bin/codemie.cmd hook --agent claude-code-otlp');
      });

      it('creates settings.json and defaults a fresh connection to Global', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const expectedPath = join(homeDir, '.claude', 'settings.json');
        expect(result).toEqual({
          written: true,
          path: expectedPath,
          backupPath: null,
          hookEvents: HOOK_EVENTS.length,
          envVars: CODEMIE_ENV_KEYS.length,
          allowlist: [],
        });

        expect(existsSync(join(homeDir, '.claude'))).toBe(true);
        expect(existsSync(expectedPath)).toBe(true);
        expect(existsSync(expectedPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);

        const settings = await readJson(expectedPath);
        expect(settings.env).toEqual({
          ...buildExpectedEnv(mockState),
          [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]',
        });

        for (const event of HOOK_EVENTS) {
          expect(settings.hooks[event]).toEqual([codemieHookGroup(event)]);
        }
      });

      it('adds the current project with an explicit project scope without removing existing allowed projects', async () => {
        const priorProjects = [join(homeDir, 'project-a'), join(homeDir, 'project-b')];
        await Promise.all(priorProjects.map((path) => mkdir(path, { recursive: true })));
        const canonicalPriorProjects = await Promise.all(priorProjects.map((path) => realpath(path)));
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({
            env: {
              [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: JSON.stringify(canonicalPriorProjects),
            },
          })
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });
        const canonicalRoot = await realpath(projectDir);

        expect(result.allowlist).toEqual([...canonicalPriorProjects, canonicalRoot]);
        expect((await readJson(settingsPath)).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe(
          JSON.stringify([...canonicalPriorProjects, canonicalRoot])
        );
      });

      it('replaces existing project entries with a Global allowlist when scope is omitted', async () => {
        const priorProject = join(homeDir, 'project-a');
        await mkdir(priorProject, { recursive: true });
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({
            env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: JSON.stringify([await realpath(priorProject)]) },
          })
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.allowlist).toEqual([]);
        expect((await readJson(settingsPath)).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe('[]');
      });

      it('writes a Global allowlist when scope is omitted on a fresh install', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.allowlist).toEqual([]);
        expect(
          (await readJson(join(homeDir, '.claude', 'settings.json'))).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]
        ).toBe('[]');
      });

      it('narrows an explicitly Global allowlist to only the current project with scope "project"', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({ env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]' } })
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });

        expect(result.allowlist).toEqual([await realpath(projectDir)]);
        expect((await readJson(settingsPath)).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe(
          JSON.stringify([await realpath(projectDir)])
        );
      });

      it('writes every hook entry without an async field, except PostCompact, so Claude Code runs the rest synchronously', async () => {
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        for (const event of HOOK_EVENTS) {
          if (event === 'PostCompact') continue;
          expect(settings.hooks[event][0].hooks[0].async).toBeUndefined();
          expect(settings.hooks[event][0].hooks[0].timeout).toBe(
            event === 'UserPromptSubmit' ? CODEMIE_USER_PROMPT_HOOK_TIMEOUT_SECONDS : CODEMIE_HOOK_TIMEOUT_SECONDS
          );
        }
      });

      it('gives UserPromptSubmit a 180s timeout so the SSO sign-in wait finishes first', async () => {
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        expect(settings.hooks.UserPromptSubmit[0].hooks[0].timeout).toBe(180);
        expect(settings.hooks.UserPromptSubmit[0].hooks[0].statusMessage).toContain('continue automatically');
      });

      it('writes the given promptStatus as the UserPromptSubmit status text, and none for null', async () => {
        await writeClaudeCodeOtlpConfig({ promptStatus: 'Collecting analytics locally' });
        let settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        expect(settings.hooks.UserPromptSubmit[0].hooks[0].statusMessage).toBe('Collecting analytics locally');

        await writeClaudeCodeOtlpConfig({ promptStatus: null });
        settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        expect(settings.hooks.UserPromptSubmit[0].hooks[0]).not.toHaveProperty('statusMessage');
      });

      it('writes PostCompact as async with the longer timeout, so it never blocks Claude Code or the user\'s turn', async () => {
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const settings = await readJson(join(homeDir, '.claude', 'settings.json'));
        expect(settings.hooks.PostCompact[0].hooks[0].async).toBe(true);
        expect(settings.hooks.PostCompact[0].hooks[0].timeout).toBe(CODEMIE_POST_COMPACT_HOOK_TIMEOUT_SECONDS);
      });

      it('writes to the user-level settings and tracks the project root when scope is "project"', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });

        const expectedPath = join(homeDir, '.claude', 'settings.json');
        expect(result.path).toBe(expectedPath);
        expect(existsSync(join(projectDir, '.claude', 'settings.json'))).toBe(false);

        const canonicalRoot = await realpath(projectDir);
        expect(result.allowlist).toEqual([canonicalRoot]);
        expect((await readJson(expectedPath)).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe(JSON.stringify([canonicalRoot]));

        const again = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });
        expect(again.allowlist).toEqual([canonicalRoot]);
      });

      it('resets the allowlist to [] on a user-scope rerun', async () => {
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'user' });
        expect(result.allowlist).toEqual([]);
      });

      it('aborts before writing when the existing allowlist is invalid, unless overwritten', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const original = JSON.stringify({ env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: 'not-json' } });
        await writeFile(settingsPath, original);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toBeInstanceOf(ConfigurationError);
        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(/--overwrite/);
        expect(await readRaw(settingsPath)).toBe(original);

        const forced = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });
        expect(forced.allowlist).toEqual([]);

        const forcedProject = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true, scope: 'project' });
        expect(forcedProject.allowlist).toEqual([await realpath(projectDir)]);
      });

      it('writes to home dir when scope is "user"', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'user' });

        expect(result.path).toBe(join(homeDir, '.claude', 'settings.json'));
      });

      it('preserves foreign settings/hooks and creates a backup on first write', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const original = {
          theme: 'dark',
          env: { FOO: 'bar' },
          hooks: {
            PreToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: 'some-other-tool' }] },
            ],
          },
        };
        await writeFile(settingsPath, JSON.stringify(original, null, 2));

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        expect(existsSync(result.backupPath!)).toBe(true);
        expect(await readJson(result.backupPath!)).toEqual(original);

        const merged = await readJson(settingsPath);
        expect(merged.theme).toBe('dark');
        expect(merged.env).toEqual(expect.objectContaining({ FOO: 'bar', ...buildExpectedEnv(mockState) }));
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'some-other-tool' }] },
          codemieHookGroup(),
        ]);
        expect(merged.hooks.SessionStart).toEqual([codemieHookGroup()]);
      });

      it('is idempotent for a fresh install: rerunning does not create a backup or duplicate hooks', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');

        const first = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
        expect(first.backupPath).toBeNull();

        const afterFirst = await readJson(settingsPath);

        const second = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
        const afterSecond = await readJson(settingsPath);

        expect(second.backupPath).toBeNull();
        expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
        expect(afterSecond).toEqual(afterFirst);
        for (const event of HOOK_EVENTS) {
          expect(afterSecond.hooks[event]).toHaveLength(1);
        }
      });

      it('rerunning on a pre-existing foreign file keeps the original backup untouched and avoids duplicate hooks', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const original = {
          env: { FOO: 'bar' },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'some-other-tool' }] }],
          },
        };
        await writeFile(settingsPath, JSON.stringify(original, null, 2));

        const first = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
        expect(first.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);

        const second = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
        expect(second.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);

        expect(await readJson(second.backupPath!)).toEqual(original);

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'some-other-tool' }] },
          codemieHookGroup(),
        ]);
        for (const event of HOOK_EVENTS) {
          expect(merged.hooks[event]).toHaveLength(event === 'PreToolUse' ? 2 : 1);
        }
      });

      it('rebuilds a missing backup from stripped content (not a raw copy) when settings are already managed', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // Already managed (has our hook group + our env keys) AND has foreign content,
        // but no backup file exists yet.
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              theme: 'dark',
              env: { FOO: 'bar', OTEL_LOGS_EXPORTER: 'otlp' },
              hooks: { PreToolUse: [codemieHookGroup(), { matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] }] },
            },
            null, 2
          )
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        const backup = await readJson(result.backupPath!);
        expect(backup.theme).toBe('dark');
        expect(backup.env).toEqual({ FOO: 'bar' }); // codemie env keys stripped, not copied
        expect(backup.hooks.PreToolUse).toEqual([{ matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] }]);
      });

      it('CR-003: a foreign value under a managed env key name (via --overwrite) is preserved verbatim in the backup, not stripped', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // Foreign, unrelated value that happens to reuse one of our managed
        // env var names — requires --overwrite since it conflicts with what this
        // tool would write. No codemie hook group, no backup file yet.
        const original = { env: { OTEL_LOGS_EXPORTER: 'jaeger' } };
        await writeFile(settingsPath, JSON.stringify(original, null, 2));

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        // A value mismatch must NOT be treated as "already managed" — the
        // foreign value is preserved via a raw copy, not stripped out.
        expect(await readJson(result.backupPath!)).toEqual(original);
      });

      it('CR-001: treats env-only management as already-managed, never raw-copying a live bearer token into the backup', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // Codemie's own ENDPOINT+HEADERS pair present, hooks already stripped by
        // another process. (HEADERS-without-ENDPOINT deliberately not tested
        // here — codemie's write path never produces that state; see the "own
        // unrelated Bearer-auth collector" test below for that guard.)
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              theme: 'dark',
              env: {
                FOO: 'bar',
                OTEL_EXPORTER_OTLP_ENDPOINT: `${mockState.url}/v1/analytics/otlp`,
                OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${mockState.gatewayKey}`,
              },
            },
            null, 2
          )
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        const backup = await readJson(result.backupPath!);
        expect(backup).toEqual({ theme: 'dark', env: { FOO: 'bar' } });
      });

      it('refreshes the backup to reflect the latest pre-connect state on reconnect after a disconnect and manual edit', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({ env: { STEP: 'A' } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });     // connect #1: backup snapshots STEP: A
        await removeClaudeCodeOtlpConfig();    // disconnect: leaves { env: { STEP: 'A' } }, backup removed
        await writeFile(settingsPath, JSON.stringify({ env: { STEP: 'B' } }, null, 2)); // manual edit

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE }); // connect #2

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        expect(await readJson(result.backupPath!)).toEqual({ env: { STEP: 'B' } });
      });

      it('overwrites a single conflicting env value when overwrite is true', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://conflicting.example.com' } }, null, 2)
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

        expect(result.written).toBe(true);
        const merged = await readJson(settingsPath);
        expect(merged.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`${mockState.url}/v1/analytics/otlp`);
      });

      it('overwrites every conflicting codemie env key when overwrite is true, leaving unrelated env vars alone', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const conflictingEnv = CODEMIE_ENV_KEYS.reduce<Record<string, string>>((acc, key) => {
          acc[key] = `conflicting-${key}`;
          return acc;
        }, {});
        await writeFile(
          settingsPath,
          JSON.stringify({ env: { ...conflictingEnv, KEEP_ME: 'yes' } }, null, 2)
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

        expect(result.written).toBe(true);
        const merged = await readJson(settingsPath);
        expect(merged.env).toEqual({
          KEEP_ME: 'yes',
          ...buildExpectedEnv(mockState),
          [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]',
        });
      });

      it('does not require overwrite when existing env values already match the desired codemie values', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({ env: { OTEL_LOGS_EXPORTER: 'otlp' } }, null, 2));

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.written).toBe(true);
      });

      it('(CR-003) does not require overwrite when OTEL_EXPORTER_OTLP_PROTOCOL still holds the pre-upgrade http/protobuf value, and migrates it to http/json', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({ env: { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf' } }, null, 2)
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.written).toBe(true);
        const merged = await readJson(settingsPath);
        expect(merged.env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe('http/json');
      });

      it('overwrites a malformed (non-array) existing hooks event value when overwrite is true', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: 'not-an-array' } }, null, 2));

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

        expect(result.written).toBe(true);
        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([codemieHookGroup()]);
      });

      it('dedups multiple stale whole-codemie hook groups down to exactly one, preserving foreign groups', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const staleCodemieEntryA = {
          matcher: '',
          hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER} --old-flag` }],
        };
        const staleCodemieEntryB = {
          matcher: 'x',
          hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }],
        };
        const foreignEntry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'unrelated-tool' }] };

        await writeFile(
          settingsPath,
          JSON.stringify(
            { hooks: { SessionStart: [foreignEntry, staleCodemieEntryA, staleCodemieEntryB] } },
            null,
            2
          )
        );

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.SessionStart).toEqual([foreignEntry, codemieHookGroup()]);
      });

      it('backs up a pre-existing minimal ("{}") settings file, unlike a genuinely missing file', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, '{}');

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        expect(await readRaw(result.backupPath!)).toBe('{}');
      });

      it('backs up a pre-existing empty-string settings file', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, '');

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(result.backupPath).toBe(settingsPath + SETTINGS_BACKUP_SUFFIX);
        expect(await readRaw(result.backupPath!)).toBe('');

        const merged = await readJson(settingsPath);
        expect(merged.env).toEqual({
          ...buildExpectedEnv(mockState),
          [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]',
        });
        for (const event of HOOK_EVENTS) {
          expect(merged.hooks[event]).toEqual([codemieHookGroup(event)]);
        }
      });

      it('logs a sanitized info message describing the write', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        expect(sanitizeLogArgs).toHaveBeenCalledWith(
          expect.objectContaining({
            settingsPath: result.path,
            backupPath: result.backupPath,
            hookEvents: HOOK_EVENTS.length,
            envVars: CODEMIE_ENV_KEYS.length,
          })
        );
        expect(logger.info).toHaveBeenCalledTimes(1);
      });
    });

    describe('keepProjectList', () => {
      const settingsPath = () => join(homeDir, '.claude', 'settings.json');
      async function storeFilter(value: string): Promise<void> {
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath(), JSON.stringify({ env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: value } }));
      }
      async function storeTwoProjects(): Promise<string> {
        const projects = [join(homeDir, 'project-a'), join(homeDir, 'project-b')];
        await Promise.all(projects.map((path) => mkdir(path, { recursive: true })));
        const stored = JSON.stringify(await Promise.all(projects.map((path) => realpath(path))));
        await storeFilter(stored);
        return stored;
      }

      it('writes a stored list of two projects back as it is with no scope', async () => {
        const stored = await storeTwoProjects();

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, keepProjectList: true });

        expect((await readJson(settingsPath())).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe(stored);
      });

      it('tracks all projects when nothing is stored', async () => {
        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, keepProjectList: true });

        expect(result.allowlist).toEqual([]);
        expect((await readJson(settingsPath())).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe('[]');
      });

      it('resets a stored list with scope user, as without the option', async () => {
        await storeTwoProjects();

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, keepProjectList: true, scope: 'user' });

        expect((await readJson(settingsPath())).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe('[]');
      });

      it('throws on an invalid stored list without --force', async () => {
        await storeFilter('not-json');

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, keepProjectList: true })).rejects.toBeInstanceOf(ConfigurationError);
      });

      it('tracks all projects over an invalid stored list with --overwrite', async () => {
        await storeFilter('not-json');

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, keepProjectList: true, overwrite: true });

        expect((await readJson(settingsPath())).env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe('[]');
      });
    });

    describe('regression: hook groups must never lose foreign commands', () => {
      it('preserves a user command that shares a group with the codemie command (codemie command first)', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo my-own-hook' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: '', hooks: [{ type: 'command', command: 'echo my-own-hook' }] },
          codemieHookGroup(),
        ]);
      });

      it('preserves a user command that shares a group with the codemie command (codemie command last)', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: 'echo my-own-hook' },
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: '', hooks: [{ type: 'command', command: 'echo my-own-hook' }] },
          codemieHookGroup(),
        ]);
      });

      it('preserves multiple foreign commands in the same group, in their original order', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: 'echo first' },
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo second' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          {
            matcher: '',
            hooks: [
              { type: 'command', command: 'echo first' },
              { type: 'command', command: 'echo second' },
            ],
          },
          codemieHookGroup(),
        ]);
      });

      it('preserves the original matcher on a mixed group that used a non-empty matcher', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo bash-only-hook' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo bash-only-hook' }] },
          codemieHookGroup(),
        ]);
      });

      it('is idempotent for a mixed group across repeated runs (no duplication, foreign command still survives)', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo my-own-hook' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const merged = await readJson(settingsPath);
        expect(merged.hooks.PreToolUse).toEqual([
          { matcher: '', hooks: [{ type: 'command', command: 'echo my-own-hook' }] },
          codemieHookGroup(),
        ]);
      });
    });

    describe('error paths (regression guardrails)', () => {
      it('throws ConfigurationError when there is no live proxy daemon, and touches nothing on disk', async () => {
        vi.mocked(readState).mockResolvedValueOnce(null as any);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);
        expect(existsSync(join(homeDir, '.claude'))).toBe(false);
      });

      it('throws ConfigurationError on invalid JSON in the existing settings file and leaves it unchanged', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const invalidContent = '{ not valid json';
        await writeFile(settingsPath, invalidContent);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);

        expect(await readRaw(settingsPath)).toBe(invalidContent);
        expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
      });

      it('throws ConfigurationError when the existing settings JSON is not an object', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const arrayContent = '[1, 2, 3]';
        await writeFile(settingsPath, arrayContent);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);

        expect(await readRaw(settingsPath)).toBe(arrayContent);
        expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
      });

      it('throws ConfigurationError on a conflicting env value without overwrite, and does not modify the file or create a backup', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const original = { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://conflicting.example.com' } };
        const originalRaw = JSON.stringify(original, null, 2);
        await writeFile(settingsPath, originalRaw);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);
        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(/--overwrite/);

        expect(await readRaw(settingsPath)).toBe(originalRaw);
        expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
      });
    });

    describe('a daemon on another port or with another gateway key', () => {
      it.each([
        ['an earlier port', { url: 'http://127.0.0.1:4001', gatewayKey: mockState.gatewayKey }],
        ['an earlier gateway key', { url: mockState.url, gatewayKey: 'old-gateway-key' }],
        ['an earlier port and key', { url: 'http://127.0.0.1:4001', gatewayKey: 'old-gateway-key' }],
      ])('re-points codemie\'s own pair written for %s without --overwrite, and keeps it out of the backup', async (_label, earlier) => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({ theme: 'dark', env: buildExpectedEnv(earlier) }, null, 2));

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const after = await readJson(settingsPath);
        expect(after.env).toMatchObject(buildExpectedEnv(mockState));
        const backup = await readJson(result.backupPath!);
        expect(backup).toEqual({ theme: 'dark' });
      });

      it.each([
        ['localhost', 'http://localhost:4001/v1/analytics/otlp'],
        ['a remote collector', 'https://collector.example.com/v1/analytics/otlp'],
      ])('still refuses a Bearer endpoint on %s without --overwrite and leaves the file unchanged', async (_label, endpoint) => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const originalRaw = JSON.stringify(
          { env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer user-token' } },
          null, 2
        );
        await writeFile(settingsPath, originalRaw);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(/--overwrite/);

        expect(await readRaw(settingsPath)).toBe(originalRaw);
        expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
      });

      it('still refuses a local-daemon endpoint paired with a header that is not a Bearer token', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        const originalRaw = JSON.stringify(
          { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp', OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=user-key' } },
          null, 2
        );
        await writeFile(settingsPath, originalRaw);

        await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(/--overwrite/);

        expect(await readRaw(settingsPath)).toBe(originalRaw);
      });
    });

    it('throws ConfigurationError when an existing hooks event value is not an array, without overwrite, and leaves the file unchanged', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      const original = { hooks: { PreToolUse: 'not-an-array' } };
      const originalRaw = JSON.stringify(original, null, 2);
      await writeFile(settingsPath, originalRaw);

      await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);

      expect(await readRaw(settingsPath)).toBe(originalRaw);
      expect(existsSync(settingsPath + SETTINGS_BACKUP_SUFFIX)).toBe(false);
    });

    it('throws ConfigurationError for a non-array hooks value even under an event name outside HOOK_EVENTS', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      const original = { hooks: { SomeRetiredEvent: 'not-an-array' } };
      const originalRaw = JSON.stringify(original, null, 2);
      await writeFile(settingsPath, originalRaw);

      await expect(writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE })).rejects.toThrow(ConfigurationError);
      expect(await readRaw(settingsPath)).toBe(originalRaw);
    });
  });

  describe('removeClaudeCodeOtlpConfig', () => {
    describe('happy paths', () => {
      it('returns removed:false and touches nothing when no settings file exists', async () => {
        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "noop", reason: "no Claude Code settings file found", removed: false, path: null });
        expect(existsSync(join(homeDir, '.claude'))).toBe(false);
      });

      it('resolves the project root when scope is "project"', async () => {
        const result = await removeClaudeCodeOtlpConfig({ scope: 'project' });

        expect(result).toEqual({ mode: "noop", reason: "no Claude Code settings file found", removed: false, path: null });
      });

      it('does not require a live proxy daemon', async () => {
        const result = await removeClaudeCodeOtlpConfig();

        expect(result.removed).toBe(false);
        expect(readState).not.toHaveBeenCalled();
      });

      it('strips codemie env keys and codemie-only hook groups, preserving foreign settings', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              theme: 'dark',
              env: { FOO: 'bar', OTEL_LOGS_EXPORTER: 'otlp', CLAUDE_CODE_ENABLE_TELEMETRY: '1' },
              hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] }] },
            },
            null,
            2
          )
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "full", removed: true, path: settingsPath });
        const final = await readJson(settingsPath);
        expect(final.theme).toBe('dark');
        expect(final.env).toEqual({ FOO: 'bar' });
        expect(final.hooks).toBeUndefined();
      });

      it('preserves a malformed (non-array) existing hook event value as-is', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({ theme: 'x', hooks: { PreToolUse: 'not-an-array' } }, null, 2)
        );

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.hooks.PreToolUse).toBe('not-an-array');
      });

      it('deletes the settings file without restoring backup content, and removes the backup, when stripping leaves settings fully empty', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // A backup exists holding an OLD value the user has since removed — it
        // must never come back, even though it's the only backup available.
        await writeFile(backupPath, JSON.stringify({ env: { STEP: 'B' } }, null, 2));

        // Real codemie-owned values (not a generic placeholder): ownership is
        // now checked by VALUE, so a fake 'whatever' would no longer count as ours.
        const codemieOnlyEnv = buildExpectedEnv(mockState);
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              env: codemieOnlyEnv,
              hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] }] },
            },
            null,
            2
          )
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: 'full', removed: true, path: settingsPath });
        expect(existsSync(settingsPath)).toBe(false);
        expect(existsSync(backupPath)).toBe(false);
      });

      it('deletes the settings file when stripping leaves it fully empty and no backup exists', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // Real codemie-owned values (not a generic placeholder): ownership is
        // now checked by VALUE, so a fake 'whatever' would no longer count as ours.
        const codemieOnlyEnv = buildExpectedEnv(mockState);
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              env: codemieOnlyEnv,
              hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] }] },
            },
            null,
            2
          )
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "full", removed: true, path: settingsPath });
        expect(existsSync(settingsPath)).toBe(false);
      });

      it.skipIf(process.platform === 'win32')('writes {} through a linked settings file left fully empty and keeps the link', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const target = join(homeDir, 'dotfiles', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await mkdir(join(homeDir, 'dotfiles'), { recursive: true });
        await writeFile(
          target,
          JSON.stringify(
            {
              env: buildExpectedEnv(mockState),
              hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] }] },
            },
            null,
            2
          )
        );
        await symlink(target, settingsPath);

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: 'full', removed: true, path: settingsPath });
        expect((await lstat(settingsPath)).isSymbolicLink()).toBe(true);
        expect(await readJson(target)).toEqual({});
      });

      it.skipIf(process.platform === 'win32')('removes a linked settings file left fully empty whose target cannot be written, with one warning', async () => {
        if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const targetDir = join(homeDir, 'read-only-dotfiles');
        const target = join(targetDir, 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await mkdir(targetDir, { recursive: true });
        const bytes = JSON.stringify(
          {
            env: buildExpectedEnv(mockState),
            hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] }] },
          },
          null,
          2
        );
        await writeFile(target, bytes);
        await symlink(target, settingsPath);

        await chmod(targetDir, 0o555);
        let result: Awaited<ReturnType<typeof removeClaudeCodeOtlpConfig>>;
        try {
          result = await removeClaudeCodeOtlpConfig();
        } finally {
          await chmod(targetDir, 0o755);
        }

        expect(result).toEqual({ mode: 'full', removed: true, path: settingsPath });
        expect(existsSync(settingsPath)).toBe(false);
        expect(await readRaw(target)).toBe(bytes);
        expect(logger.warn).toHaveBeenCalledTimes(1);
      });

      it('logs a sanitized info message describing the removal', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({ theme: 'dark', hooks: { PreToolUse: [codemieHookGroup()] } }, null, 2)
        );

        await removeClaudeCodeOtlpConfig();

        expect(sanitizeLogArgs).toHaveBeenCalledWith(expect.objectContaining({ settingsPath }));
        expect(logger.info).toHaveBeenCalledTimes(1);
      });
    });

    describe('regression: hook groups must never lose foreign commands', () => {
      it('preserves a user command that shares a group with the codemie command when disconnecting', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo my-own-hook' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        const result = await removeClaudeCodeOtlpConfig();

        expect(result.removed).toBe(true);
        const final = await readJson(settingsPath);
        expect(final.hooks.PreToolUse).toEqual([
          { matcher: '', hooks: [{ type: 'command', command: 'echo my-own-hook' }] },
        ]);
      });

      it('preserves multiple foreign commands in the same group when disconnecting', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: 'echo first' },
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo second' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.hooks.PreToolUse).toEqual([
          {
            matcher: '',
            hooks: [
              { type: 'command', command: 'echo first' },
              { type: 'command', command: 'echo second' },
            ],
          },
        ]);
      });

      it('removes the backup once disconnect succeeds, even when foreign content remains', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(backupPath, JSON.stringify({}, null, 2));

        const mixedGroup = {
          matcher: '',
          hooks: [
            { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
            { type: 'command', command: 'echo my-own-hook' },
          ],
        };
        await writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [mixedGroup] } }, null, 2));

        const result = await removeClaudeCodeOtlpConfig();

        expect(result.removed).toBe(true);
        expect(existsSync(backupPath)).toBe(false);
      });

      it.skipIf(process.platform === 'win32')('restores from a linked backup and deletes its target and the link', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        const target = join(homeDir, 'dotfiles', 'settings.json' + SETTINGS_BACKUP_SUFFIX);
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await mkdir(join(homeDir, 'dotfiles'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify(
            { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.corp.example', OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=USER-SECRET' } },
            null,
            2
          )
        );
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });
        await rename(backupPath, target);
        await symlink(target, backupPath);

        const result = await removeClaudeCodeOtlpConfig();

        expect(result.removed).toBe(true);
        const final = await readJson(settingsPath);
        expect(final.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://collector.corp.example');
        expect(final.env.OTEL_EXPORTER_OTLP_HEADERS).toBe('x-api-key=USER-SECRET');
        expect(existsSync(target)).toBe(false);
        await expect(lstat(backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    });

    describe('regression: EPMCDME-15375 — never restore values the user changed/removed after connect', () => {
      it('never restores a value the user removed after the latest connect', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(settingsPath, JSON.stringify({ env: { STEP: 'A' } }, null, 2));
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });                                               // connect #1
        await removeClaudeCodeOtlpConfig();                                              // disconnect: leaves STEP:A, backup gone
        await writeFile(settingsPath, JSON.stringify({ env: { STEP: 'B' } }, null, 2));   // manual edit
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });                                               // connect #2: backup now snapshots STEP:B

        // User deletes STEP themselves, leaving only codemie's own keys.
        const beforeFinalDisconnect = await readJson(settingsPath);
        delete beforeFinalDisconnect.env.STEP;
        await writeFile(settingsPath, JSON.stringify(beforeFinalDisconnect, null, 2));

        await removeClaudeCodeOtlpConfig();                                              // final disconnect

        expect(existsSync(settingsPath)).toBe(false); // nothing foreign remained -> deleted, not restored
        expect(existsSync(backupPath)).toBe(false);
      });
    });

    describe('regression: ownership is checked by VALUE, not by key presence', () => {
      it('preserves the user\'s own OTEL setup (endpoint, header with a secret) through overwrite-connect + disconnect, even though CLAUDE_CODE_ENABLE_TELEMETRY coincidentally already equals codemie\'s own value', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        // A real pre-existing telemetry setup pointed at the user's own collector.
        // CLAUDE_CODE_ENABLE_TELEMETRY is '1' here too — a value that happens to be
        // identical to codemie's own fixed value, but for an unrelated reason.
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              env: {
                CLAUDE_CODE_ENABLE_TELEMETRY: '1',
                OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.corp.example',
                OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=USER-SECRET',
                KEEP: '1',
              },
            },
            null,
            2
          )
        );

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });
        expect(existsSync(backupPath)).toBe(true);
        const backupAfterConnect = await readJson(backupPath);
        expect(backupAfterConnect.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://collector.corp.example');
        expect(backupAfterConnect.env.OTEL_EXPORTER_OTLP_HEADERS).toBe('x-api-key=USER-SECRET');

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://collector.corp.example');
        expect(final.env.OTEL_EXPORTER_OTLP_HEADERS).toBe('x-api-key=USER-SECRET');
        expect(final.env.KEEP).toBe('1');
        expect(existsSync(backupPath)).toBe(false);
      });

      it('keeps a user edit of a codemie-managed env key made directly in the file after connect (AC3), even with no backup involved', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2));
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        // User points OTEL_LOGS_EXPORTER at their own collector after connecting.
        const afterConnect = await readJson(settingsPath);
        afterConnect.env.OTEL_LOGS_EXPORTER = 'console';
        await writeFile(settingsPath, JSON.stringify(afterConnect, null, 2));

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.env.OTEL_LOGS_EXPORTER).toBe('console');
        expect(final.theme).toBe('dark');
      });

      it('does not throw when a codemie-managed env key has been nulled out in the JSON', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2));
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

        const afterConnect = await readJson(settingsPath);
        afterConnect.env.OTEL_EXPORTER_OTLP_ENDPOINT = null;
        afterConnect.env.OTEL_EXPORTER_OTLP_HEADERS = null;
        await writeFile(settingsPath, JSON.stringify(afterConnect, null, 2));

        await expect(removeClaudeCodeOtlpConfig()).resolves.not.toThrow();
      });

      it('(finding #4) does not restore a stale codemie header onto a user\'s own unrelated Bearer-auth collector set up after connect', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2));
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true }); // displaces nothing here, just establishes a connected file

        // User repoints BOTH endpoint and header at their own unrelated collector.
        // 'Authorization=Bearer ...' alone is the generic HTTP auth scheme, not
        // something unique to codemie, so this must not be misread as "ours".
        const afterConnect = await readJson(settingsPath);
        afterConnect.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://my-own-collector.example/v1/traces';
        afterConnect.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer MY-OWN-TOKEN';
        await writeFile(settingsPath, JSON.stringify(afterConnect, null, 2));

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://my-own-collector.example/v1/traces');
        expect(final.env.OTEL_EXPORTER_OTLP_HEADERS).toBe('Authorization=Bearer MY-OWN-TOKEN');
      });

      it('(finding #4, CRITICAL regression guard) a foreign Bearer header equal to the DEFAULT, non-secret gateway key, with no matching ENDPOINT, is never treated as codemie-owned', async () => {
        // spawnDaemon's default gatewayKey ('codemie-proxy') is a fixed, non-secret
        // string when none is configured — matching HEADERS against it alone is no
        // stronger than the generic Bearer prefix, so ownership must require the
        // ENDPOINT pairing too.
        // Hooks already carry codemie's marker (so `alreadyManaged` is true via
        // hooks alone and the "already managed" strip-and-rebuild path — not
        // the unrelated "first connect" raw-copy path — is what's actually
        // under test here), while HEADERS alone coincidentally equals the
        // default gateway key, with no matching ENDPOINT alongside it.
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify(
            {
              theme: 'dark',
              hooks: { PreToolUse: [codemieHookGroup()] },
              env: { FOO: 'bar', OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy' },
            },
            null, 2
          )
        );

        const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true }); // conflicting HEADERS value requires --overwrite regardless

        const backup = await readJson(result.backupPath!);
        expect(backup).toEqual({ theme: 'dark', env: { FOO: 'bar', OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy' } });
      });
    });

    describe('regression: finding #5 — a malformed hook `--overwrite` displaces is restored like a displaced env value', () => {
      it('restores a malformed Stop hook `--overwrite` dropped at connect, on disconnect, if the user never replaced it', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(
          settingsPath,
          JSON.stringify({ hooks: { Stop: { command: 'my-own-stop.sh' } }, env: { KEEP: '1' } }, null, 2)
        );

        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });
        const afterConnect = await readJson(settingsPath);
        expect(Array.isArray(afterConnect.hooks.Stop)).toBe(true); // malformed value was replaced with our array

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.hooks?.Stop).toEqual({ command: 'my-own-stop.sh' });
        expect(final.env.KEEP).toBe('1');
      });

      it('does NOT restore a displaced malformed hook if the user replaced that event with their own entry after connect (AC3)', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(
          settingsPath,
          JSON.stringify({ hooks: { Stop: { command: 'my-own-stop.sh' } } }, null, 2)
        );
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

        // User replaces the Stop hook with their own valid entry after connecting.
        const afterConnect = await readJson(settingsPath);
        afterConnect.hooks.Stop = [{ matcher: '', hooks: [{ type: 'command', command: 'my-new-own-stop.sh' }] }];
        await writeFile(settingsPath, JSON.stringify(afterConnect, null, 2));

        await removeClaudeCodeOtlpConfig();

        const final = await readJson(settingsPath);
        expect(final.hooks.Stop).toEqual([{ matcher: '', hooks: [{ type: 'command', command: 'my-new-own-stop.sh' }] }]);
      });

      it('carries a displaced malformed hook forward into a refreshed backup across a reconnect with no intervening disconnect', async () => {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await mkdir(join(homeDir, '.claude'), { recursive: true });

        await writeFile(
          settingsPath,
          JSON.stringify({ hooks: { Stop: { command: 'my-own-stop.sh' } } }, null, 2)
        );
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true }); // connect #1: displaces the malformed hook into the backup

        // Reconnect (e.g. --scope project), no disconnect in between.
        await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });

        const backup = await readJson(backupPath);
        expect(backup.hooks?.Stop).toEqual({ command: 'my-own-stop.sh' });
      });
    });

    describe('nothing codemie-owned to remove', () => {
      async function seedSettings(content: string): Promise<string> {
        const settingsPath = join(homeDir, '.claude', 'settings.json');
        await mkdir(join(homeDir, '.claude'), { recursive: true });
        await writeFile(settingsPath, content);
        return settingsPath;
      }

      it('returns removed:false and leaves a foreign-only file byte-identical without logging', async () => {
        const raw = JSON.stringify(
          {
            theme: 'dark',
            env: { FOO: 'bar' },
            hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] },
          }
        );
        const settingsPath = await seedSettings(raw);

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "noop", reason: "no CodeMie entries found", removed: false, path: settingsPath });
        expect(await readRaw(settingsPath)).toBe(raw);
        expect(logger.info).not.toHaveBeenCalled();
      });

      it('does not delete or restore from backup when the file is an empty object', async () => {
        const settingsPath = await seedSettings('{}');
        const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
        await writeFile(backupPath, JSON.stringify({ theme: 'from-backup' }));

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "noop", reason: "no CodeMie entries found", removed: false, path: settingsPath });
        expect(await readRaw(settingsPath)).toBe('{}');
        expect(existsSync(backupPath)).toBe(true);
      });

      it('reports an "absent" reason for project scope when the allowlist key is not set', async () => {
        const settingsPath = await seedSettings(
          JSON.stringify({ theme: 'dark', env: { OTEL_LOGS_EXPORTER: 'otlp' }, hooks: { Stop: [codemieHookGroup()] } })
        );

        const result = await removeClaudeCodeOtlpConfig({ scope: 'project' });

        expect(result).toEqual({
          mode: 'noop',
          reason: `${CODEMIE_ANALYTICS_PROJECT_FILTER_ENV} is not set`,
          removed: false,
          path: settingsPath,
        });
        expect(result.reason).toBe('CODEMIE_ANALYTICS_PROJECT_FILTER is not set');
      });

      it('project scope over an empty (all projects) list names the Claude-only exclude', async () => {
        await seedSettings(JSON.stringify({ env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]' }, hooks: { Stop: [codemieHookGroup()] } }));

        const result = await removeClaudeCodeOtlpConfig({ scope: 'project' });

        expect(result.removed).toBe(false);
        expect(result.reason).toBe(
          'all projects are tracked (no per-project entries); to stop one project use: codemie proxy analytics exclude --claude-otlp'
        );
      });

      it('returns removed:true when only codemie env keys are present (no hooks)', async () => {
        const settingsPath = await seedSettings(
          JSON.stringify({ theme: 'dark', env: { FOO: 'bar', OTEL_LOGS_EXPORTER: 'otlp' } })
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "full", removed: true, path: settingsPath });
        const final = await readJson(settingsPath);
        expect(final.env).toEqual({ FOO: 'bar' });
        expect(final.theme).toBe('dark');
      });

      it('(CR-003) strips a pre-upgrade http/protobuf OTEL_EXPORTER_OTLP_PROTOCOL value on disconnect', async () => {
        const settingsPath = await seedSettings(
          JSON.stringify({
            theme: 'dark',
            env: { FOO: 'bar', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf' },
            hooks: { Stop: [codemieHookGroup()] },
          })
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: 'full', removed: true, path: settingsPath });
        const final = await readJson(settingsPath);
        expect(final.env).toEqual({ FOO: 'bar' });
        expect(final.theme).toBe('dark');
      });

      it('returns removed:true when only a codemie hook is present (no env keys)', async () => {
        const settingsPath = await seedSettings(
          JSON.stringify({ theme: 'dark', hooks: { Stop: [codemieHookGroup()] } })
        );

        const result = await removeClaudeCodeOtlpConfig();

        expect(result).toEqual({ mode: "full", removed: true, path: settingsPath });
        const final = await readJson(settingsPath);
        expect(final.hooks).toBeUndefined();
        expect(final.theme).toBe('dark');
      });
    });
  });

  describe('regression: connect + disconnect round-trips', () => {
    it('round-trips back to the original file when connect is followed by disconnect', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      const original = {
        theme: 'dark',
        env: { FOO: 'bar' },
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'some-other-tool' }] }],
        },
      };
      await writeFile(settingsPath, JSON.stringify(original, null, 2));

      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      await removeClaudeCodeOtlpConfig();

      const final = await readJson(settingsPath);
      expect(final).toEqual(original);
    });

    it('reproduces the reported bug scenario end-to-end and confirms the foreign command survives connect -> manual edit -> reconnect -> disconnect', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');

      // Step 1: `codemie proxy connect --claude-code-otlp` (fresh install)
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

      // Step 2: user manually adds their own command into the SAME PreToolUse
      // group as codemie's command (exact snippet from the bug report).
      const afterConnect = await readJson(settingsPath);
      afterConnect.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'echo my-own-hook' });
      await writeFile(settingsPath, JSON.stringify(afterConnect, null, 2));

      // Step 3: reconnect
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      const afterReconnect = await readJson(settingsPath);
      const reconnectCommands = afterReconnect.hooks.PreToolUse.flatMap((g: any) =>
        g.hooks.map((h: any) => h.command)
      );
      expect(reconnectCommands).toContain('echo my-own-hook');

      // Step 4: `codemie proxy disconnect --claude-code-otlp`
      await removeClaudeCodeOtlpConfig();
      const final = await readJson(settingsPath);
      const finalCommands = (final.hooks?.PreToolUse ?? []).flatMap((g: any) =>
        g.hooks.map((h: any) => h.command)
      );

      expect(finalCommands).toContain('echo my-own-hook');
      expect(finalCommands.some((c: string) => c.includes(CODEMIE_COMMAND_MARKER))).toBe(false);
    });
  });

  describe('regression: no orphaned commands if a hook event is no longer managed', () => {
    it('cleans up an orphaned event that contains only a stale codemie command', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      // Simulates an event a PREVIOUS version of this tool managed, that the
      // CURRENT HOOK_EVENTS list no longer includes.
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              SomeRetiredEvent: [
                { matcher: '', hooks: [{ type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` }] },
              ],
            },
          },
          null,
          2
        )
      );

      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

      const merged = await readJson(settingsPath);
      expect(merged.hooks.SomeRetiredEvent).toBeUndefined();
      for (const event of HOOK_EVENTS) {
        expect(merged.hooks[event]).toEqual([codemieHookGroup(event)]);
      }
    });

    it('preserves a foreign command in an orphaned event while stripping the stale codemie command from it', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              SomeRetiredEvent: [
                {
                  matcher: '',
                  hooks: [
                    { type: 'command', command: `codemie ${CODEMIE_COMMAND_MARKER}` },
                    { type: 'command', command: 'echo still-here' },
                  ],
                },
              ],
            },
          },
          null,
          2
        )
      );

      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

      const merged = await readJson(settingsPath);
      expect(merged.hooks.SomeRetiredEvent).toEqual([
        { matcher: '', hooks: [{ type: 'command', command: 'echo still-here' }] },
      ]);
      const stillHasCodemieCommand = merged.hooks.SomeRetiredEvent.some((g: any) =>
        g.hooks.some((h: any) => h.command.includes(CODEMIE_COMMAND_MARKER))
      );
      expect(stillHasCodemieCommand).toBe(false);
    });
  });

  describe('regression: defensive hardening (findings #10, #11)', () => {
    it('(finding #10) a non-string value in the backup file is dropped, never raw-copied into the live settings', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      // Live file: codemie's own hook marker + codemie's own current value for
      // OTEL_LOGS_EXPORTER (so disconnect's ownership gate actually strips it
      // and considers it a candidate for restoration), plus one genuine
      // foreign key.
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: { Stop: [codemieHookGroup()] },
            env: { FOO: 'bar', OTEL_LOGS_EXPORTER: 'otlp' },
          },
          null, 2
        )
      );
      // Backup file corrupted (e.g. hand-edited, or written by an older/foreign
      // tool): a non-string value under a CODEMIE_ENV_KEYS member.
      await writeFile(backupPath, JSON.stringify({ env: { OTEL_LOGS_EXPORTER: 42 } }, null, 2));

      await removeClaudeCodeOtlpConfig();

      const final = await readJson(settingsPath);
      expect(final.env).toEqual({ FOO: 'bar' });
      expect(final.env.OTEL_LOGS_EXPORTER).toBeUndefined();
    });

    it('(finding #11) disconnect succeeds even when removing the stale backup file fails (e.g. EPERM)', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      const backupPath = settingsPath + SETTINGS_BACKUP_SUFFIX;
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ env: { FOO: 'bar' } }, null, 2));

      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      expect(existsSync(backupPath)).toBe(true);

      vi.mocked(fsPromises.unlink).mockRejectedValueOnce(
        Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' })
      );

      const result = await removeClaudeCodeOtlpConfig();

      expect(fsPromises.unlink).toHaveBeenCalledWith(backupPath);
      expect(result.removed).toBe(true);
      const final = await readJson(settingsPath);
      expect(final.env.FOO).toBe('bar');
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('regression: symmetric ENDPOINT/HEADERS pairing and value-gated allowlist key', () => {
    it('does not treat a foreign ENDPOINT as codemie-owned just because it happens to share our path suffix, when HEADERS does not pair with it', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      // Hooks already carry codemie's marker (alreadyManaged=true via hooks),
      // while the user's own collector coincidentally uses the same
      // '/v1/analytics/otlp' path suffix but a non-Bearer auth scheme.
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: { Stop: [codemieHookGroup()] },
            env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://my-own-collector.example/v1/analytics/otlp', OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=USER-SECRET' },
          },
          null, 2
        )
      );

      const result = await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, overwrite: true });

      const backup = await readJson(result.backupPath!);
      expect(backup.env).toEqual({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://my-own-collector.example/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=USER-SECRET',
      });
    });

    it('preserves an unrelated env var that happens to share the allowlist key name but holds a non-allowlist value', async () => {
      const settingsPath = join(homeDir, '.claude', 'settings.json');
      await mkdir(join(homeDir, '.claude'), { recursive: true });

      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: { Stop: [codemieHookGroup()] },
            env: { [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: 'not-a-json-array-at-all' },
          },
          null, 2
        )
      );

      await removeClaudeCodeOtlpConfig();

      const final = await readJson(settingsPath);
      expect(final.env[CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]).toBe('not-a-json-array-at-all');
    });
  });

  describe('regression: EPMCDME-16396 — claude-analytics.json survives connect/disconnect', () => {
    async function readPreferencesBytes(): Promise<string> {
      return readFile(join(homeDir, '.codemie', 'claude-analytics.json'), 'utf-8');
    }

    it('writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: "user" }) leaves claude-analytics.json byte-identical', async () => {
      const { updateClaudeAnalyticsPreferences } = await import(
        '@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js'
      );
      await updateClaudeAnalyticsPreferences((current) => ({ ...current, excludedProjects: ['/work/a'] }));
      const before = await readPreferencesBytes();

      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'user' });

      expect(await readPreferencesBytes()).toBe(before);
    });

    it('removeClaudeCodeOtlpConfig() leaves claude-analytics.json byte-identical', async () => {
      const { updateClaudeAnalyticsPreferences } = await import(
        '@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js'
      );
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      await updateClaudeAnalyticsPreferences((current) => ({ ...current, enabled: false }));
      const before = await readPreferencesBytes();

      await removeClaudeCodeOtlpConfig();

      expect(await readPreferencesBytes()).toBe(before);
    });
  });

  describe('isClaudeCodeOtlpOnProtobuf (CR-015)', () => {
    const settingsPath = (): string => join(homeDir, '.claude', 'settings.json');
    const setProtocol = async (protocol: string): Promise<void> => {
      const settings = await readJson(settingsPath());
      settings.env.OTEL_EXPORTER_OTLP_PROTOCOL = protocol;
      await writeFile(settingsPath(), JSON.stringify(settings, null, 2));
    };

    it('is false before any connection and for a connection that exports http/json', async () => {
      expect(await isClaudeCodeOtlpOnProtobuf()).toBe(false);
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      expect(await isClaudeCodeOtlpOnProtobuf()).toBe(false);
    });

    it('is true for a CodeMie connection whose settings export http/protobuf', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      await setProtocol('http/protobuf');
      expect(await isClaudeCodeOtlpOnProtobuf()).toBe(true);
    });

    it('is false for http/protobuf that does not point at the CodeMie daemon (not ours to switch)', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      await setProtocol('http/protobuf');
      const settings = await readJson(settingsPath());
      settings.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector.example.com/v1';
      await writeFile(settingsPath(), JSON.stringify(settings, null, 2));
      expect(await isClaudeCodeOtlpOnProtobuf()).toBe(false);
    });

    it('is false when the settings file cannot be parsed', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      await writeFile(settingsPath(), '{ not json');
      expect(await isClaudeCodeOtlpOnProtobuf()).toBe(false);
    });
  });

  describe('isClaudeCodeOtlpConnected', () => {
    it('resolves false when nothing has connected yet', async () => {
      expect(await isClaudeCodeOtlpConnected()).toBe(false);
    });

    it('resolves true once CodeMie owns the OTLP endpoint/headers pair', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });

      expect(await isClaudeCodeOtlpConnected()).toBe(true);
    });
  });

  describe('hasClaudeCodeOtlpEntries', () => {
    const CODEMIE_ENV = {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
    };

    async function writeSettings(text: string): Promise<void> {
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      await writeFile(join(homeDir, '.claude', 'settings.json'), text);
    }

    it("is true for CodeMie's hooks alone", async () => {
      await writeSettings(JSON.stringify({ hooks: { Stop: [codemieHookGroup()] } }));

      expect(await hasClaudeCodeOtlpEntries()).toBe(true);
    });

    it("is true for no hook and CodeMie's own telemetry env; the hooks predicate stays false", async () => {
      await writeSettings(JSON.stringify({ env: CODEMIE_ENV }));

      expect(await hasClaudeCodeOtlpEntries()).toBe(true);
      expect(await hasClaudeCodeOtlpHooks()).toBe(false);
    });

    it("is false for no hook and the user's own telemetry, the fixed values CodeMie also writes included", async () => {
      await writeSettings(JSON.stringify({ env: {
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.invalid',
      } }));

      expect(await hasClaudeCodeOtlpEntries()).toBe(false);
    });

    it("is false for no hook and a pair of CodeMie's shape on another host", async () => {
      await writeSettings(JSON.stringify({ env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://analytics.example.invalid/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer user-own-token',
      } }));

      expect(await hasClaudeCodeOtlpEntries()).toBe(false);
    });

    it('is false with no settings file', async () => {
      expect(await hasClaudeCodeOtlpEntries()).toBe(false);
    });

    it('rejects with a ConfigurationError for a settings file that does not parse', async () => {
      await writeSettings('{ "env": ');

      await expect(hasClaudeCodeOtlpEntries()).rejects.toBeInstanceOf(ConfigurationError);
    });
  });

  describe('the hook runtime and the owned env keys', () => {
    const HOME_ENV = { CODEMIE_HOME: '/data/codemie' };
    const settingsPath = (): string => join(homeDir, '.claude', 'settings.json');

    async function writeSettings(value: unknown): Promise<string> {
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      const text = JSON.stringify(value, null, 2);
      await writeFile(settingsPath(), text);
      return text;
    }

    it("writes the runtime's env beside CodeMie's telemetry keys", async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: null, runtime: { node: '/opt/node', env: HOME_ENV } });

      expect((await readJson(settingsPath())).env).toEqual({
        ...buildExpectedEnv(mockState),
        CODEMIE_HOME: '/data/codemie',
        [CODEMIE_ANALYTICS_PROJECT_FILTER_ENV]: '[]',
      });
    });

    it('takes a runtime env key already there with the same value as no conflict, written once', async () => {
      await writeSettings({ env: { CODEMIE_HOME: '/data/codemie' } });

      await writeClaudeCodeOtlpConfig({ promptStatus: null, runtime: { node: '/opt/node', env: HOME_ENV } });

      const raw = await readRaw(settingsPath());
      expect(raw.split('"CODEMIE_HOME"')).toHaveLength(2);
      expect(JSON.parse(raw).env.CODEMIE_HOME).toBe('/data/codemie');
    });

    it('refuses a runtime env key there with another value through the conflict error, the file untouched', async () => {
      const before = await writeSettings({ env: { CODEMIE_HOME: '/elsewhere' } });

      const rejection = writeClaudeCodeOtlpConfig({ promptStatus: null, runtime: { node: '/opt/node', env: HOME_ENV } });
      await expect(rejection).rejects.toMatchObject({
        message: 'Claude Code settings already contain conflicting env values for: CODEMIE_HOME=/elsewhere — re-run with --overwrite to replace them',
      });
      await expect(rejection).rejects.toHaveProperty('foundEnv', { CODEMIE_HOME: '/elsewhere' });
      await expect(rejection).rejects.toBeInstanceOf(ClaudeCodeSettingsConflictError);
      await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
      expect(await readRaw(settingsPath())).toBe(before);
    });

    it('the removal with ownedEnv deletes the key at the owned value', async () => {
      await writeSettings({ theme: 'dark', env: { CODEMIE_HOME: '/data/codemie' } });

      expect((await removeClaudeCodeOtlpConfig({ ownedEnv: HOME_ENV })).removed).toBe(true);
      expect(await readJson(settingsPath())).toEqual({ theme: 'dark' });
    });

    it('the removal with ownedEnv keeps the key at another value', async () => {
      const before = await writeSettings({ theme: 'dark', env: { CODEMIE_HOME: '/elsewhere' } });

      expect((await removeClaudeCodeOtlpConfig({ ownedEnv: HOME_ENV })).removed).toBe(false);
      expect(await readRaw(settingsPath())).toBe(before);
    });

    it('the removal without ownedEnv keeps the key', async () => {
      await writeSettings({ env: { CODEMIE_HOME: '/data/codemie' }, hooks: { Stop: [codemieHookGroup()] } });

      await removeClaudeCodeOtlpConfig();

      expect((await readJson(settingsPath())).env).toEqual({ CODEMIE_HOME: '/data/codemie' });
    });

    it("hasClaudeCodeOtlpEntries is true for an owned key alone, never for the user's own telemetry values", async () => {
      await writeSettings({ env: { CODEMIE_HOME: '/data/codemie' } });
      expect(await hasClaudeCodeOtlpEntries(HOME_ENV)).toBe(true);
      expect(await hasClaudeCodeOtlpEntries()).toBe(false);

      await writeSettings({ env: { CODEMIE_HOME: '/elsewhere', CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp' } });
      expect(await hasClaudeCodeOtlpEntries(HOME_ENV)).toBe(false);
    });
  });

  describe('OTLP endpoint continuity', () => {
    const live = { url: 'http://127.0.0.1:60005', gatewayKey: 'gk-new' };
    const settingsPath = () => join(homeDir, '.claude', 'settings.json');

    it('merges a user edit made after the mismatch check into the fresh settings', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE });
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(readFile).mockImplementationOnce(async (path) => {
        const snapshot = await actual.readFile(path, 'utf-8');
        const edited = JSON.parse(snapshot);
        edited.theme = 'concurrent-user-edit';
        await actual.writeFile(settingsPath(), JSON.stringify(edited));
        return snapshot;
      });

      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(true);
      const saved = await readJson(settingsPath());
      expect(saved.theme).toBe('concurrent-user-edit');
      expect(saved.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`${live.url}/v1/analytics/otlp`);
    });

    it('re-points only the CodeMie endpoint/header at the live daemon and keeps everything else', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, scope: 'project' });
      const before = await readJson(settingsPath());
      before.env.USER_VAR = 'keep';
      before.theme = 'dark';
      await writeFile(settingsPath(), JSON.stringify(before, null, 2));

      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(true);

      const after = await readJson(settingsPath());
      expect(after.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://127.0.0.1:60005/v1/analytics/otlp');
      expect(after.env.OTEL_EXPORTER_OTLP_HEADERS).toBe('Authorization=Bearer gk-new');
      expect({ ...after, env: { ...after.env, OTEL_EXPORTER_OTLP_ENDPOINT: 0, OTEL_EXPORTER_OTLP_HEADERS: 0 } })
        .toEqual({ ...before, env: { ...before.env, OTEL_EXPORTER_OTLP_ENDPOINT: 0, OTEL_EXPORTER_OTLP_HEADERS: 0 } });
      expect(await checkClaudeCodeOtlpEndpoint(live)).toMatchObject({ matches: true });
      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(false);
    });

    it('leaves a foreign (non-CodeMie) endpoint and a missing file untouched', async () => {
      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(false);
      expect(existsSync(settingsPath())).toBe(false);

      await mkdir(join(homeDir, '.claude'), { recursive: true });
      const foreign = JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' } });
      await writeFile(settingsPath(), foreign);

      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(false);
      expect(await checkClaudeCodeOtlpEndpoint(live)).toBeNull();
      expect(await readConfiguredOtlpPort()).toBeNull();
      expect(await readRaw(settingsPath())).toBe(foreign);
    });

    it.each([
      ['remote same-suffix endpoint', 'https://collector.example/v1/analytics/otlp'],
      ['localhost host', 'http://localhost:4001/v1/analytics/otlp'],
      ['https loopback', 'https://127.0.0.1:4001/v1/analytics/otlp'],
      ['extra path prefix', 'http://127.0.0.1:4001/x/v1/analytics/otlp'],
      ['malformed URL', 'not a url/v1/analytics/otlp'],
    ])('never treats a user-owned destination as CodeMie-owned: %s', async (_name, endpoint) => {
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      const raw = JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer user-token' } });
      await writeFile(settingsPath(), raw);

      expect(await checkClaudeCodeOtlpEndpoint(live)).toBeNull();
      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(false);
      expect(await readConfiguredOtlpPort()).toBeNull();
      expect(await readRaw(settingsPath())).toBe(raw);
    });

    it('reports a header-only mismatch', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE }); // :41999, key test-gateway-key-123

      expect(await checkClaudeCodeOtlpEndpoint({ url: mockState.url, gatewayKey: 'rotated' }))
        .toMatchObject({ matches: false, configured: 'http://127.0.0.1:41999/v1/analytics/otlp', expected: 'http://127.0.0.1:41999/v1/analytics/otlp' });
    });

    it('reports the port Claude Code is told to export to, and a mismatch against the live daemon', async () => {
      await writeClaudeCodeOtlpConfig({ promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE }); // mockState: :41999

      expect(await readConfiguredOtlpPort()).toBe(41999);
      expect(await checkClaudeCodeOtlpEndpoint(live)).toEqual({
        configured: 'http://127.0.0.1:41999/v1/analytics/otlp',
        expected: 'http://127.0.0.1:60005/v1/analytics/otlp',
        matches: false,
      });
    });

    it('never throws on corrupt settings', async () => {
      await mkdir(join(homeDir, '.claude'), { recursive: true });
      await writeFile(settingsPath(), '{not json');

      expect(await refreshClaudeCodeOtlpEndpoint(live)).toBe(false);
      expect(await readConfiguredOtlpPort()).toBeNull();
    });
  });
});
