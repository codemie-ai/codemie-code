/**
 * EPMCDME-19084: a `codemie-claude` launch leaves Claude Code's telemetry to the user's own OTLP collector.
 *
 * Since CLI 0.17.6 the per-launch `--settings` file overrode the user's `OTEL_EXPORTER_OTLP_ENDPOINT`, so a
 * collector the user had set received nothing. The real `codemie-claude` entry runs in a child process with a
 * private CODEMIE_HOME and HOME and a stand-in `claude` that records the `--settings` file it is given and the
 * environment it starts with. What Claude Code then puts on the wire is Claude Code's own behaviour, so the
 * assertions stop at what the launch hands it.
 *
 * Only what a real process boundary adds is here: which settings file the launch writes, and what the environment
 * keeps. What counts as a collector (the switch, the exporters, the address) is tabled in
 * src/agents/plugins/claude/__tests__/own-collector.test.ts, and the SSO branch in claude.plugin.otlp-preflight.test.ts.
 * A JWT launch is used because it needs no login and no backend, yet reaches the same decision.
 *
 * Like the other `cli` integration tests this suite runs against a prebuilt dist (`npm run build` first). It needs a
 * POSIX shell for the stand-in `claude`, and a host whose managed Claude settings name no collector.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { createClaudeShim } from '../helpers/claude-shim.js';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedRunResult } from '../helpers/isolated-cli.js';

const DIST_ENTRY = resolve('./dist/agents/core/AgentCLI.js');
const CLAUDE_ENTRY = resolve('./bin/codemie-claude.js');

const TEST_TIMEOUT_MS = 60_000;
const SPAWN_TIMEOUT_MS = 40_000;

const PROFILE = 'own-collector-test';
const COLLECTOR = 'http://127.0.0.1:4318';
const SERVICE_NAME = 'epm-pbi-claude';
const RESOURCE_ATTRIBUTES = 'ticket.id=EPMCDME-19084,run.id=run-77,app.name=epm-pbi,app.version=9.9.9';

/** The user's own collector, as the reporting team sets it in the shell. */
const OWN_COLLECTOR_ENV: Record<string, string> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_TRACES_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  OTEL_EXPORTER_OTLP_ENDPOINT: COLLECTOR,
  OTEL_SERVICE_NAME: SERVICE_NAME,
  OTEL_RESOURCE_ATTRIBUTES: RESOURCE_ATTRIBUTES,
};

/** The names of the launch's OTel `env` that would override what the user set. */
const OTEL_OVERRIDE = /^(OTEL_|CLAUDE_CODE_ENABLE_TELEMETRY)/;

interface Launch {
  result: IsolatedRunResult;
  /** The launch's `--settings` value parsed, or null when the launch passed none. */
  settings: { env?: Record<string, string> } | null;
  /** The environment Claude Code starts with. */
  env: Record<string, string>;
}

let sandbox: string;
let claudeShimDir: string;
let caseNumber = 0;

/** A JWT profile, so the launch needs no login and no reachable backend. */
function writeProfile(codemieHome: string): void {
  writeFileSync(
    join(codemieHome, 'codemie-cli.config.json'),
    JSON.stringify({
      version: 2,
      activeProfile: PROFILE,
      profiles: {
        [PROFILE]: {
          name: PROFILE,
          provider: 'bearer-auth',
          authMethod: 'jwt',
          baseUrl: 'http://127.0.0.1:9/own-collector-test',
          codeMieUrl: 'http://127.0.0.1:9',
          model: 'claude-sonnet-5-5',
        },
      },
    }),
    'utf-8'
  );
}

/** Runs `codemie-claude --task` once in a fresh sandbox; `userSettings` is written to the Claude user settings. */
function launch(env: Record<string, string>, userSettings?: Record<string, unknown>): Launch {
  const root = join(sandbox, `case-${++caseNumber}`);
  const codemieHome = realDir(join(root, 'codemie-home'));
  const userHome = realDir(join(root, 'user-home'));
  const project = realDir(join(root, 'project'));
  const capture = realDir(join(root, 'capture'));
  writeProfile(codemieHome);
  if (userSettings) {
    mkdirSync(join(userHome, '.claude'), { recursive: true });
    writeFileSync(join(userHome, '.claude', 'settings.json'), JSON.stringify(userSettings), 'utf-8');
  }

  const result = runIsolatedCli({ codemieHome, userHome }, ['--jwt-token', 'own-collector-test-token', '--task', 'say ok'], {
    cwd: project,
    entry: CLAUDE_ENTRY,
    pathPrefix: claudeShimDir,
    timeoutMs: SPAWN_TIMEOUT_MS,
    env: {
      CLAUDE_CONFIG_DIR: join(userHome, '.claude'),
      CODEMIE_AUTO_UPDATE: 'false',
      CODEMIE_NO_PROMPTS: '1',
      SHIM_CAPTURE: capture,
      ...env,
    },
  });

  const settingsFile = join(capture, 'settings.json');
  const envFile = join(capture, 'env.txt');
  const envLines = existsSync(envFile) ? readFileSync(envFile, 'utf-8').split('\n') : [];
  return {
    result,
    settings: existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf-8')) : null,
    env: Object.fromEntries(
      envLines.filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    ),
  };
}

function writtenOtelNames(run: Launch): string[] {
  return Object.keys(run.settings?.env ?? {}).filter((name) => OTEL_OVERRIDE.test(name));
}

describe.skipIf(process.platform === 'win32')('codemie-claude with a collector the user set (EPMCDME-19084)', () => {
  let shellCollector: Launch;

  beforeAll(() => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error(`${DIST_ENTRY} not found: run \`npm run build\` before the cli integration tests.`);
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-own-collector-')));
    claudeShimDir = createClaudeShim(join(sandbox, 'claude-shim'), { capture: true });
    // One launch serves both assertions on the reporting team's setup.
    shellCollector = launch(OWN_COLLECTOR_ENV);
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  it('writes no OTel settings when the collector is in the shell, so Claude Code exports as the user set', () => {
    expectExit(shellCollector.result, 0);
    expect(shellCollector.env.OTEL_EXPORTER_OTLP_ENDPOINT, describeRun(shellCollector.result)).toBe(COLLECTOR);
    // The per-launch settings beat the environment in Claude Code, so none of these may be written there.
    expect(writtenOtelNames(shellCollector)).toEqual([]);
  });

  it('hands Claude Code the service name and resource attributes exactly as the user set them', () => {
    expect(shellCollector.env.OTEL_SERVICE_NAME, describeRun(shellCollector.result)).toBe(SERVICE_NAME);
    expect(shellCollector.env.OTEL_RESOURCE_ATTRIBUTES).toBe(RESOURCE_ATTRIBUTES);
    expect(shellCollector.env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe('http/protobuf');
    expect(shellCollector.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe('1');
  });

  it('writes no OTel settings when the collector is only in the Claude user settings', () => {
    const run = launch({}, { env: OWN_COLLECTOR_ENV });

    expectExit(run.result, 0);
    expect(writtenOtelNames(run), describeRun(run.result)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('still turns Claude Code export off for a launch with no collector (the default path)', () => {
    const run = launch({});

    expectExit(run.result, 0);
    expect(run.settings?.env, describeRun(run.result)).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: '0',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_TRACES_EXPORTER: 'none',
    });
    expect(run.settings?.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
  }, TEST_TIMEOUT_MS);
});
