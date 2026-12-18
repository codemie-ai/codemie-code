/**
 * `codemie list` and `codemie update --check` must not hang when an agent's
 * `--version` probe hangs.
 *
 * The built CLI runs in a child process with an isolated CODEMIE_HOME and user home. A fake
 * `copilot` on PATH ignores SIGTERM, keeps its stdout open and never exits, which is the
 * stand-in for the hung Copilot CLI that used to block every list/update run. Both commands
 * must finish inside the probe bound, report Copilot's version as unknown, and still handle the
 * other agents.
 *
 * POSIX only: on Windows the kill path is `taskkill /T /F` with no SIGTERM/SIGKILL escalation,
 * so a SIGTERM-ignoring script cannot be reproduced there.
 *
 * Runs against a prebuilt dist (CI downloads the build artifact; locally run `npm run build`
 * first) and never builds it itself.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedRunResult } from '../../helpers/isolated-cli.js';

const DIST_ENTRY = resolve('./dist/cli/index.js');

// Approved bound: 5000 ms probe timeout + 500 ms SIGKILL grace (src/utils/exec.ts VERSION_PROBE_OPTIONS)
// plus an allowance for scheduling jitter on a loaded runner. It applies to the extra time the hung
// copilot adds over a control run, not to the absolute wall time.
const PROBE_TIMEOUT_MS = 5000;
const KILL_GRACE_MS = 500;
const CI_ALLOWANCE_MS = 2000;
const MAX_EXTRA_MS = PROBE_TIMEOUT_MS + KILL_GRACE_MS + CI_ALLOWANCE_MS;

// Hard ceiling: an unbounded probe fails here instead of running to the spawn timeout.
const ABSOLUTE_CEILING_MS = 25_000;
const SPAWN_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;

const CODEX_VERSION = '0.29.5';
const FAKE_LATEST_VERSION = '99.0.0';

let sandbox: string;
let shimDir: string;
let codemieHome: string;
let userHome: string;
let hermeticPath: string;

function writeShim(name: string, body: string): void {
  const file = join(shimDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, 'utf-8');
  chmodSync(file, 0o755);
}

interface TimedRun {
  run: IsolatedRunResult;
  elapsedMs: number;
  probeInvocations: number;
}

function runTimed(args: string[], markerName: string, fastCopilot = false): TimedRun {
  const marker = join(sandbox, markerName);
  const started = Date.now();
  const run = runIsolatedCli({ codemieHome, userHome }, args, {
    cwd: sandbox,
    timeoutMs: SPAWN_TIMEOUT_MS,
    env: { PATH: hermeticPath, FAKE_COPILOT_MARKER: marker, ...(fastCopilot ? { FAKE_COPILOT_FAST: '1' } : {}) },
  });
  const elapsedMs = Date.now() - started;
  const probeInvocations = existsSync(marker) ? readFileSync(marker, 'utf-8').split('\n').filter(Boolean).length : 0;
  return { run, elapsedMs, probeInvocations };
}

interface ControlAndHung {
  control: TimedRun;
  hung: TimedRun;
  extraMs: number;
}

// The bound is relative to a control: the command's own baseline (node start-up, other agents'
// probes) varies with machine load, only the time the hung copilot adds is the fix's contract.
function runControlThenHung(args: string[], name: string): ControlAndHung {
  const control = runTimed(args, `${name}-control.log`, true);
  const hung = runTimed(args, `${name}-hung.log`);
  return { control, hung, extraMs: hung.elapsedMs - control.elapsedMs };
}

/** Output a user would see when the probe went wrong: a timeout message, the debug line or a stack frame. */
const PROBE_FAILURE_TEXT = /timed out|Version probe failed|\n\s+at .+:\d+:\d+/i;

describe.skipIf(process.platform === 'win32')('Agent version probes are bounded when copilot --version hangs', () => {
  beforeAll(() => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error(`${DIST_ENTRY} not found: run \`npm run build\` before the cli integration tests.`);
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-version-probe-')));
    shimDir = realDir(join(sandbox, 'shims'));
    codemieHome = realDir(join(sandbox, 'codemie-home'));
    userHome = realDir(join(sandbox, 'user-home'));
    // Hermetic PATH: only the fakes, a `node` for the CLI's own child processes and the system
    // directories the `#!/bin/sh` shims need. Any other agent or npx on the machine resolves to
    // nothing, so its probe fails at once instead of adding unbounded, machine-dependent time.
    symlinkSync(process.execPath, join(shimDir, 'node'));
    hermeticPath = ['/usr/bin', '/bin'].reduce((acc, dir) => `${acc}${delimiter}${dir}`, shimDir);

    // Records that the probe really ran, ignores SIGTERM, and keeps the inherited stdout open
    // for as long as it lives, so only the SIGKILL escalation or the caller's own deadline ends it.
    // With FAKE_COPILOT_FAST set it is the control: prints a version and exits at once.
    writeShim(
      'copilot',
      'echo probe >> "$FAKE_COPILOT_MARKER"\nif [ -n "$FAKE_COPILOT_FAST" ]; then echo 1.0.0; exit 0; fi\ntrap \'\' TERM\nwhile :; do sleep 1; done'
    );
    // A well-behaved agent next to the hung one: proves the other agents are still handled.
    writeShim('codex', `echo ${CODEX_VERSION}`);
    // Keeps `update --check` off the network: every registry lookup answers at once.
    writeShim('npm', `echo ${FAKE_LATEST_VERSION}`);

    // The first run in an empty CODEMIE_HOME prints a one-time migration banner (a known product defect tracked outside this suite);
    // run once here so the assertions below read only the command's own output.
    expectExit(
      runIsolatedCli({ codemieHome, userHome }, ['proxy', 'analytics', 'status'], {
        cwd: sandbox,
        env: { PATH: hermeticPath },
      }),
      0
    );
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // @case bound-agent-version-probes_TC_001
  it(
    'codemie list finishes within the bound and prints Copilot without a version',
    () => {
      const { control, hung, extraMs } = runControlThenHung(['list'], 'list');
      const { run, elapsedMs, probeInvocations } = hung;

      expectExit(control.run, 0);
      expectExit(run, 0);
      expect(probeInvocations, 'the fake copilot must have been probed').toBeGreaterThanOrEqual(1);
      expect(extraMs, `control ${control.elapsedMs} ms, hung ${elapsedMs} ms\n${describeRun(run)}`).toBeLessThanOrEqual(MAX_EXTRA_MS);
      expect(elapsedMs, describeRun(run)).toBeLessThan(ABSOLUTE_CEILING_MS);

      const lines = run.stdout.split('\n');
      const copilotIndex = lines.findIndex((line) => /^\s*GitHub Copilot CLI\b/.test(line));
      expect(copilotIndex, run.stdout).toBeGreaterThanOrEqual(0);
      // Version unknown: the heading carries no "(<version>)" suffix.
      expect(lines[copilotIndex].trim()).toBe('GitHub Copilot CLI');
      expect(lines[copilotIndex + 1]).toContain('Command: copilot');

      // The agent whose probe answers is printed with its version.
      expect(run.stdout).toContain(`OpenAI Codex CLI (${CODEX_VERSION})`);
      // The loop ran to its end: the frameworks section after the agent list is printed.
      expect(run.stdout).toContain('Available Frameworks');

      expect(`${run.stdout}\n${run.stderr}`).not.toMatch(PROBE_FAILURE_TEXT);
    },
    TEST_TIMEOUT_MS
  );

  // @case bound-agent-version-probes_TC_001
  it(
    'codemie update --check finishes within the bound, skips Copilot and still checks other agents',
    () => {
      const { control, hung, extraMs } = runControlThenHung(['update', '--check'], 'update');
      const { run, elapsedMs, probeInvocations } = hung;

      expectExit(control.run, 0);
      expectExit(run, 0);
      expect(probeInvocations, 'the fake copilot must have been probed').toBeGreaterThanOrEqual(1);
      expect(extraMs, `control ${control.elapsedMs} ms, hung ${elapsedMs} ms\n${describeRun(run)}`).toBeLessThanOrEqual(MAX_EXTRA_MS);
      expect(elapsedMs, describeRun(run)).toBeLessThan(ABSOLUTE_CEILING_MS);

      // No version, so no update candidate for Copilot.
      expect(run.stdout).not.toContain('GitHub Copilot CLI');
      // Codex was checked against the stubbed registry answer and reported as outdated.
      expect(run.stdout).toContain('OpenAI Codex CLI');
      expect(run.stdout).toContain(`Current: ${CODEX_VERSION}`);
      expect(run.stdout).toContain(`Latest:  ${FAKE_LATEST_VERSION}`);
      expect(run.stdout).toContain('update available');

      expect(`${run.stdout}\n${run.stderr}`).not.toMatch(PROBE_FAILURE_TEXT);
    },
    TEST_TIMEOUT_MS
  );
});
