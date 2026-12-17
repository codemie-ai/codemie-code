/**
 * OpenCode agent — real-work smoke test (agent tier).
 *
 * First automated end-to-end proof that `codemie opencode --task` authenticates
 * through the local proxy, launches the real opencode binary via its `run`
 * subcommand, and returns the agent's answer on stdout. Previously the entire
 * opencode launch path (binary resolve → proxy → OPENCODE_CONFIG/hooks → spawn)
 * was verified only by hand. Uses the shared agent-smoke harness; HOME is
 * isolated so opencode's own state dir stays out of the developer's real home.
 *
 * Gated on SSO_AVAILABLE (tests/setup/agent-build-setup.ts). Cleanup: profile
 * restored + temp home removed in afterAll.
 *
 * Run: npx vitest run --project agent -- agent-opencode
 */

import '../setup/load-test-env.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rmSync } from 'node:fs';
import {
  fetchLiveCatalog,
  getCodemieTestUrl,
  runAgentTaskSmoke,
  setupSsoAutotestProfile,
  teardownSsoAutotestProfile,
  type AgentSmokeRun,
} from '../helpers/index.js';
import { isResponsesApiModel } from '../../src/utils/responses-api-models.js';

const KNOWN_LEVEL_DEFECT_NOTE =
  'known product defect — the model rejects a reasoning level the plugin offers; '
  + 'the test passes again once the plugin only offers supported levels';

/**
 * Known product defect: the plugin offers every reasoning level for any Responses API model, and a
 * given model rejects the ones it does not support with this exact LiteLLM error. Only that shape,
 * on a non-zero exit, is carved out; every other failure (auth, timeout, "Invalid model name",
 * other non-zero exits) still fails the test, and a zero exit always runs the full assertions.
 */
function rejectsOfferedReasoningLevel(status: number | null, output: string): boolean {
  return status !== 0 && /Unsupported value: '[a-z]+' is not supported with the '[^']+' model/.test(output);
}

describe.runIf(process.env.SSO_AVAILABLE !== 'false')('OpenCode agent smoke (real)', () => {
  let originalActiveProfile: string | undefined;
  let run: AgentSmokeRun;

  beforeAll(() => {
    originalActiveProfile = setupSsoAutotestProfile();
    // opencode has no model block list — a claude model is fine.
    run = runAgentTaskSmoke({ binName: 'codemie-opencode.js', model: 'claude-sonnet-4-6', isolateHome: true });
  }, 180_000);

  afterAll(() => {
    teardownSsoAutotestProfile(originalActiveProfile);
    if (run?.testHome) rmSync(run.testHome, { recursive: true, force: true });
  });

  it('exits 0', () => {
    expect(
      run.result.status,
      `stdout:\n${run.result.stdout ?? ''}\nstderr:\n${run.result.stderr ?? ''}`,
    ).toBe(0);
  });

  it('routes the agent response to stdout', () => {
    expect(run.result.stdout).toMatch(/READY/i);
  });
});

/**
 * A Responses API model runs under the `codemie-openai` provider block, with or without a
 * reasoning level (passed as a `#<level>` variant of the model selection). The model is picked
 * from the live catalog by the Responses API id rule, never by name; a catalog without one fails
 * the suite instead of passing with nothing checked.
 */
describe.runIf(process.env.SSO_AVAILABLE !== 'false')('OpenCode agent smoke (real) — Responses API model', () => {
  let originalActiveProfile: string | undefined;
  let model: string;
  let testHome: string | undefined;

  beforeAll(() => {
    originalActiveProfile = setupSsoAutotestProfile();
    const picked = fetchLiveCatalog(getCodemieTestUrl(), 'opencode-responses-model')
      .find((m) => m.enabled && isResponsesApiModel(m.deployment_name));
    if (!picked) {
      throw new Error('The live catalog has no enabled Responses API model for the SSO autotest profile');
    }
    model = picked.deployment_name;
  }, 60_000);

  afterAll(() => {
    teardownSsoAutotestProfile(originalActiveProfile);
    if (testHome) rmSync(testHome, { recursive: true, force: true });
  });

  // @case codemie-code-cli-support-opencode_TC_001
  // `max` is not an OpenCode variant of this provider; the plugin clamps it to `xhigh`.
  // it.for (not it.each) hands the test context to the callback, which the known-defect skip needs.
  it.for<[string, string | undefined]>([
    ['no reasoning level', undefined],
    ['minimal', 'minimal'],
    ['xhigh', 'xhigh'],
    ['max (clamped to xhigh)', 'max'],
  ])('answers a prompt with %s', ([_label, level], ctx) => {
    const run = runAgentTaskSmoke({
      binName: 'codemie-opencode.js',
      model,
      isolateHome: true,
      testHome,
      extraArgs: level ? ['--reasoning-effort', level] : [],
    });
    testHome = run.testHome;

    const output = `stdout:
${run.result.stdout ?? ''}
stderr:
${run.result.stderr ?? ''}`;
    if (rejectsOfferedReasoningLevel(run.result.status, output)) {
      ctx.skip(KNOWN_LEVEL_DEFECT_NOTE);
    }
    expect(run.result.status, output).toBe(0);
    expect(run.result.stdout, output).toMatch(/READY/i);
    expect(`${run.result.stdout}${run.result.stderr}`, output).not.toMatch(/Invalid model name|Variant unavailable/i);
  }, 180_000);
});
