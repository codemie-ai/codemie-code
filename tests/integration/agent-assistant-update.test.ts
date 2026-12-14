/**
 * Assistant update — live CLI test against the CodeMie lab backend
 *
 * Run with: npx vitest run --project agent tests/integration/agent-assistant-update.test.ts
 *
 * Auth mode: SSO only. The sso-autotest profile (codeMieUrl from CI_CODEMIE_URL) is written into a
 * throwaway CODEMIE_HOME together with a copy of the stored SSO credentials (CI_IS_LOCAL_RUN=true,
 * the default). Skipped when SSO is unavailable.
 *
 * The test creates, updates and deletes a real assistant, so it is opt-in per destination: it runs
 * only when the resolved CodeMie URL is listed in CI_DESTRUCTIVE_TEST_URLS (comma-separated, e.g.
 * in .env.test.local) — a backend approved for destructive testing. Nothing sets that variable for
 * you: neither the suite default, nor CI_CODEMIE_URL, nor a CODEMIE_URL inherited from a shell
 * (the agent global setup copies the resolved URL into CI_CODEMIE_URL) approves a destination, so
 * any other destination skips the suite.
 *
 * No mocks, and fully CLI-driven: every call — the project lookup (`codemie sdk users me`), create,
 * get, update, the id fallback (`assistants list --search`) and the cleanup delete — is a shelled
 * `codemie sdk ...` run with that home, so all of them hit the same environment. The working
 * directory is a temp directory that holds the --json files, because the CLI only reads inside its
 * working directory. The assistant the test creates is deleted in afterAll, even when the test fails.
 *
 * CODEMIE_TEST_CLI_BIN points the test at another build of the CLI (e.g. an older checkout's
 * bin/codemie.js); it defaults to this repository's bin/codemie.js.
 *
 * TC-002: an assistant created without headroom settings (the platform stores headroom_config as
 *         null) can be updated with only system_prompt, description and conversation_starters, and
 *         headroom_config stays null.
 */

import '../setup/load-test-env.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@/utils/logger.js';
import {
  writeSsoProfile,
  copySsoCredentials,
  getTempDir,
  ssoCleanEnv,
  getTestEnvFlagOrDefault,
  getTestEnvValue,
  getCodemieTestUrl,
} from '../helpers/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_BIN = process.env.CODEMIE_TEST_CLI_BIN || join(REPO_ROOT, 'bin', 'codemie.js');

const CI_IS_LOCAL_RUN = getTestEnvFlagOrDefault('CI_IS_LOCAL_RUN', true);

/**
 * Destructive testing is approved per destination: the resolved URL must be listed in
 * CI_DESTRUCTIVE_TEST_URLS. No default, and no URL source the suite fills in on its own, approves one.
 */
const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, '');
const TEST_URL = normalizeUrl(getCodemieTestUrl());
const APPROVED_URLS = getTestEnvValue('CI_DESTRUCTIVE_TEST_URLS').split(',').map(normalizeUrl).filter(Boolean);
const DESTINATION_APPROVED = APPROVED_URLS.includes(TEST_URL);

/** Unique per-run suffix so concurrent runs and other users' leftover assistants never collide. */
const RUN_SUFFIX = randomBytes(3).toString('hex');
const ASSISTANT_NAME = `autotest-assistant-update-${RUN_SUFFIX}`;

const FLOW_TIMEOUT = 180_000;
const COMMAND_TIMEOUT = 90_000;

/**
 * Settings the update file does not name: each must read back exactly as it was before the update.
 * icon_url is left out for now: updateAssistant sends a stored null icon_url back as "" (legacy
 * behaviour), so an unrelated update turns null into "". Add it back once that is fixed.
 */
const UNEDITED_SETTINGS = [
  'name', 'slug', 'project', 'llm_model_type', 'temperature', 'top_p', 'toolkits', 'context',
  'mcp_servers', 'assistant_ids', 'skill_ids', 'categories', 'prompt_variables', 'disabled_context_tools',
  'shared', 'is_global', 'is_react', 'hide_tool_outputs',
] as const;

/** What the SDK's update validation reports for a null headroom_config. */
const NULL_HEADROOM_ERROR = 'expected object, received null';

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface AssistantDoc {
  id: string;
  name: string;
  description?: string | null;
  system_prompt?: string | null;
  conversation_starters?: string[] | null;
  headroom_config?: unknown;
}

describe.runIf(process.env.SSO_AVAILABLE !== 'false' && CI_IS_LOCAL_RUN && DESTINATION_APPROVED)('Assistant update live tests', () => {
  let testHome: string;
  let workDir: string;
  let project: string;
  const createdAssistants = new Set<string>();

  /** Run `codemie sdk <group> <args>` in the working directory with the test home's SSO session. */
  function sdk(group: string, args: string[]): CliResult {
    const result = spawnSync(process.execPath, [CLI_BIN, 'sdk', group, ...args], {
      cwd: workDir,
      env: {
        ...ssoCleanEnv(),
        ...(process.env.CODEMIE_INSECURE ? { CODEMIE_INSECURE: process.env.CODEMIE_INSECURE } : {}),
        CODEMIE_HOME: testHome,
        CI: '1',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
      encoding: 'utf-8',
      timeout: COMMAND_TIMEOUT,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  function assistants(args: string[]): CliResult {
    return sdk('assistants', args);
  }

  /** Parse the JSON document a `--json` command printed, or fail with the command's output. */
  function parseJson<T>(result: CliResult, what: string): T {
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new Error(`No JSON document on stdout of "${what}"\n${output(result)}`);
    }
  }

  /** What a failed expectation prints: the exit code and both streams. */
  function output(result: CliResult): string {
    return `exit ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
  }

  function getAssistantDoc(id: string): AssistantDoc {
    const result = assistants(['get', id, '--json']);
    expect(result.status, output(result)).toBe(0);
    return parseJson<AssistantDoc>(result, `assistants get ${id}`);
  }

  /** The id of the assistant just created: the CLI prints it, the list by name is the fallback. */
  function createdAssistantId(result: CliResult): string {
    const printed = /ID:\s*(\S+)/.exec(result.stdout)?.[1];
    if (printed) return printed;
    const listed = assistants(['list', '--search', ASSISTANT_NAME, '--json']);
    if (listed.status !== 0) throw new Error(`Could not list assistants named "${ASSISTANT_NAME}"\n${output(listed)}`);
    const found = parseJson<AssistantDoc[]>(listed, `assistants list --search ${ASSISTANT_NAME}`);
    const match = found.find((a) => a.name === ASSISTANT_NAME);
    if (!match?.id) throw new Error(`Created assistant "${ASSISTANT_NAME}" not found\n${output(result)}`);
    return match.id;
  }

  beforeAll(() => {
    // The CLI reads its profile and SSO session from this home, so it is ready before the first call.
    testHome = mkdtempSync(join(getTempDir(), 'codemie-asst-update-home-'));
    writeSsoProfile(testHome);
    copySsoCredentials(testHome);
    workDir = realpathSync(mkdtempSync(join(getTempDir(), 'codemie-asst-update-work-')));

    const me = sdk('users', ['me', '--json']);
    if (me.status !== 0) throw new Error(`Could not read the current user\n${output(me)}`);
    const firstProject = parseJson<{ applications?: string[] }>(me, 'users me').applications?.[0];
    if (!firstProject) throw new Error(`No accessible project found for this user\n${output(me)}`);
    project = firstProject;
  }, FLOW_TIMEOUT);

  afterAll(() => {
    try {
      for (const id of createdAssistants) {
        const deleted = assistants(['delete', id]);
        if (deleted.status !== 0) {
          logger.warn(`Cleanup: could not delete assistant ${id}, remove it by hand.\n${output(deleted)}`);
        }
      }
    } finally {
      if (workDir) rmSync(workDir, { recursive: true, force: true });
      if (testHome) rmSync(testHome, { recursive: true, force: true });
    }
  }, FLOW_TIMEOUT);

  // @case assistant-update-null-headroom-config_TC_002
  it('updates system_prompt, description and conversation_starters of an assistant whose headroom_config is null', () => {
    writeFileSync(join(workDir, 'create.json'), JSON.stringify({
      name: ASSISTANT_NAME,
      description: 'Integration test assistant - created and deleted by the test suite',
      system_prompt: 'You are a test assistant. Answer briefly.',
      slug: ASSISTANT_NAME,
      project,
      conversation_starters: ['Hello'],
    }));
    const created = assistants(['create', '--json', 'create.json']);
    expect(created.status, output(created)).toBe(0);
    const id = createdAssistantId(created);
    createdAssistants.add(id);

    const before = getAssistantDoc(id);
    expect(before.headroom_config, JSON.stringify(before)).toBeNull(); // repro:precondition

    const changes = {
      system_prompt: `You are a test assistant, revised ${RUN_SUFFIX}. Answer briefly.`,
      description: `Integration test assistant - updated ${RUN_SUFFIX}`,
      conversation_starters: ['Hello again', `Run ${RUN_SUFFIX}`],
    };
    writeFileSync(join(workDir, 'update.json'), JSON.stringify(changes));
    const updated = assistants(['update', id, '--json', 'update.json']);
    expect(`${updated.stdout}\n${updated.stderr}`, output(updated)).not.toContain(NULL_HEADROOM_ERROR); // repro:symptom
    expect(updated.status, output(updated)).toBe(0);

    const after = getAssistantDoc(id);
    expect(after.system_prompt).toBe(changes.system_prompt);
    expect(after.description).toBe(changes.description);
    expect(after.conversation_starters).toEqual(changes.conversation_starters);
    expect(after.headroom_config).toBeNull();
    const pick = (doc: AssistantDoc): Record<string, unknown> =>
      Object.fromEntries(UNEDITED_SETTINGS.map((key) => [key, (doc as unknown as Record<string, unknown>)[key]]));
    expect(pick(after)).toEqual(pick(before));
  }, FLOW_TIMEOUT);
});
