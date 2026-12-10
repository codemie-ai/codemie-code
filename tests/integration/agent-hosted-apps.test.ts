/**
 * Hosted apps — live CLI tests against the CodeMie lab backend
 *
 * Run with: npx vitest run --project agent tests/integration/agent-hosted-apps.test.ts
 *
 * Auth mode: SSO only. Uses the developer's sso-autotest profile in ~/.codemie and the stored SSO
 * session (CI_IS_LOCAL_RUN=true, the default). Skipped when SSO is unavailable.
 *
 * Every app a test creates is tracked and deleted in afterAll, even when the test fails.
 * The CLI is shelled (`codemie sdk hosted-apps ...`) with its working directory set to a temp
 * directory that holds the files to upload, because the CLI only reads and writes inside its
 * working directory.
 *
 * TC-002: deploy a new app with --activate, redeploy as a new version, activate it, download it
 *         back, deploy the edited download as a third version of the same app.
 * TC-003: list (--scope, --search), get, update and delete with --json output.
 * TC-004: update with a stale --etag overwrites nothing and says to re-read the app.
 * TC-005: a build the platform rejects exits 1, is not live even with --activate, and its
 *         original cannot be downloaded.
 * TC-006: cookie writes that do not come from the CodeMie UI or the CLI marker are refused with
 *         403 CSRF_REJECTED (raw HTTP with the stored SSO cookies).
 * TC-007: a build needing a site-root or entry choice stops, continues without a new upload,
 *         and --spa sets the routing.
 */

import '../setup/load-test-env.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CodeMieClient } from 'codemie-sdk';
import { getCodemieClient } from '@/utils/sdk-client.js';
import { resolveSSOAuthForUrl } from '@/providers/plugins/sso/auth/index.js';
import { isTlsVerificationEnabled } from '@/utils/system-proxy.js';
import { logger } from '@/utils/logger.js';
import {
  writeSsoProfile,
  copySsoCredentials,
  getTempDir,
  ssoCleanEnv,
  setupSsoAutotestProfile,
  teardownSsoAutotestProfile,
  getTestEnvFlagOrDefault,
  getCodemieTestUrl,
} from '../helpers/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_BIN = join(REPO_ROOT, 'bin', 'codemie.js');

const CI_IS_LOCAL_RUN = getTestEnvFlagOrDefault('CI_IS_LOCAL_RUN', true);

/** Unique per-run suffix so concurrent runs and other users' leftover apps never collide. */
const RUN_SUFFIX = randomBytes(3).toString('hex');
const NAME_PREFIX = 'autotest-hosted';
const DESCRIPTION = 'Integration test app - created and deleted by the test suite';

/** A deploy or a deploy-ending download waits for the platform's checks, so each flow gets room. */
const FLOW_TIMEOUT = 300_000;

/** A delete during cleanup that hangs must not eat the hook's budget or block restoring the profile. */
const DELETE_TIMEOUT = 30_000;

/** What the CLI prints when the server has no version download route. */
const NO_DOWNLOAD_ROUTE_ERROR = 'cannot download hosted apps yet: it has no download route';

const CLI_MARKER_HEADER = 'X-CodeMie-Client';
const CLI_MARKER_VALUE = 'codemie-cli';

// ── Shapes of the CLI's --json documents ─────────────────────────────────────────────────────────

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface DeployDoc {
  status: string;
  app_id: string | null;
  version_id: string | null;
  link: string | null;
  activated?: boolean;
  reasons?: string[];
  roots?: string[];
  entries?: string[];
}

interface VersionDoc {
  id: string;
  sequence: number;
  validation_state: string;
  requested_configuration?: { routing_mode?: string };
  accepted?: { routing_mode?: string } | null;
}

interface AppDetailsDoc {
  app: { id: string; name: string; project?: string | null; active_version_id?: string | null; has_active_version: boolean };
  etag: string | null;
  versions: VersionDoc[];
}

interface ListDoc {
  items: Array<{
    id: string;
    name: string;
    project: string | null;
    creator: string | null;
    active_version_id: string | null;
    has_active_version: boolean;
  }>;
  next_cursor: string | null;
}

interface DownloadDoc {
  app_id: string;
  version_id: string | null;
  path: string | null;
  bytes: number | null;
  error?: string;
}

interface UpdateDoc {
  app_id: string;
  updated: boolean;
  etag: string | null;
}

interface ErrorDoc {
  status: string;
  error: string;
}

function pageHtml(marker: string): string {
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Autotest ${marker}</title></head><body><h1>${marker}</h1></body></html>\n`;
}

describe.runIf(process.env.SSO_AVAILABLE !== 'false' && CI_IS_LOCAL_RUN)('Hosted apps live tests', () => {
  let originalActiveProfile: string | undefined;
  let sdkClient: CodeMieClient;
  let testHome: string;
  let workDir: string;
  let project: string;
  const createdApps = new Set<string>();

  /** Run `codemie sdk hosted-apps <args>` in the working directory with the stored SSO session. */
  function hosted(args: string[], timeout = FLOW_TIMEOUT): CliResult {
    const result = spawnSync(process.execPath, [CLI_BIN, 'sdk', 'hosted-apps', ...args], {
      cwd: workDir,
      env: {
        ...ssoCleanEnv(),
        // ssoCleanEnv() drops every CODEMIE_* variable; keep the TLS opt-out so the CLI and the raw requests agree.
        ...(process.env.CODEMIE_INSECURE ? { CODEMIE_INSECURE: process.env.CODEMIE_INSECURE } : {}),
        CODEMIE_HOME: testHome,
        CI: '1',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
      encoding: 'utf-8',
      timeout,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** Run a `--json` command and parse the one document it writes to stdout. */
  function hostedJson<T>(args: string[]): { result: CliResult; doc: T } {
    const result = hosted([...args, '--json']);
    try {
      return { result, doc: JSON.parse(result.stdout) as T };
    } catch {
      throw new Error(`No JSON document on stdout of "${args.join(' ')}" (exit ${result.status}).\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    }
  }

  /** What a failed expectation prints: the exit code and both streams. */
  function output(result: CliResult): string {
    return `exit ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
  }

  function trackApp(appId: string | null, result: CliResult): string {
    if (!appId) throw new Error(`The deploy reported no app id\n${output(result)}`);
    createdApps.add(appId);
    return appId;
  }

  function getApp(appId: string): AppDetailsDoc {
    const { result, doc } = hostedJson<AppDetailsDoc>(['get', appId]);
    expect(result.status, output(result)).toBe(0);
    return doc;
  }

  /** Deploy a one-page app as a new, live app; every flow that needs an app to work on starts here. */
  function deployNewApp(name: string, file: string, html: string): { appId: string; versionId: string } {
    writeFileSync(join(workDir, file), html);
    const { result, doc } = hostedJson<DeployDoc>([
      'deploy', file, '--name', name, '--description', DESCRIPTION, '--project', project, '--activate',
    ]);
    const appId = trackApp(doc.app_id, result);
    expect(result.status, output(result)).toBe(0);
    expect(doc.status, output(result)).toBe('accepted');
    if (!doc.version_id) throw new Error(`The deploy reported no version id\n${output(result)}`);
    return { appId, versionId: doc.version_id };
  }

  beforeAll(async () => {
    originalActiveProfile = setupSsoAutotestProfile();
    // CREDENTIALS_DIR in src/utils/security.ts is a module-level constant resolved from
    // CODEMIE_HOME at import time, and the agent vitest project points CODEMIE_HOME at a
    // throwaway temp home: the real credentials are copied there before the in-process lookups.
    if (process.env.CODEMIE_HOME) copySsoCredentials(process.env.CODEMIE_HOME);
    sdkClient = await getCodemieClient(true);

    const aboutUser = await sdkClient.users.aboutMe();
    const firstProject = aboutUser.applications[0];
    if (!firstProject) throw new Error('No accessible project found for this user');
    project = firstProject;

    testHome = mkdtempSync(join(getTempDir(), 'codemie-hosted-home-'));
    writeSsoProfile(testHome);
    copySsoCredentials(testHome);
    workDir = realpathSync(mkdtempSync(join(getTempDir(), 'codemie-hosted-work-')));
  }, FLOW_TIMEOUT);

  afterAll(() => {
    try {
      // `hosted()` wraps spawnSync, which never throws: a failed or timed-out delete shows only in its status.
      for (const appId of createdApps) {
        const deleted = hosted(['delete', appId], DELETE_TIMEOUT);
        if (deleted.status !== 0) logger.warn(`Cleanup: could not delete hosted app ${appId}, remove it by hand.\n${output(deleted)}`);
      }
    } finally {
      // The profile and the temp dirs are restored even when a delete hangs or the hook times out.
      if (workDir) rmSync(workDir, { recursive: true, force: true });
      if (testHome) rmSync(testHome, { recursive: true, force: true });
      teardownSsoAutotestProfile(originalActiveProfile);
    }
  }, FLOW_TIMEOUT);

  // ── TC-002: deploy, redeploy, activate, download, redeploy the download ─────────────────────────
  describe('TC-002 - deploy a new app, redeploy as a new version, download it back', () => {
    const name = `${NAME_PREFIX}-flow-${RUN_SUFFIX}`;
    const firstHtml = pageHtml('first version');
    const secondHtml = pageHtml('second version');
    let appId: string;
    let firstVersion: string;
    let secondVersion: string;

    // @case manage-hosted-apps-sdk-codemie_TC_002
    it('deploys a new app with --activate and the first version is the live one', () => {
      writeFileSync(join(workDir, 'first.html'), firstHtml);

      const { result, doc } = hostedJson<DeployDoc>([
        'deploy', 'first.html', '--name', name, '--description', DESCRIPTION, '--project', project, '--activate',
      ]);

      appId = trackApp(doc.app_id, result);
      expect(result.status, output(result)).toBe(0);
      expect(doc.status).toBe('accepted');
      expect(doc.activated).toBe(true);
      expect(doc.version_id).toEqual(expect.any(String));
      firstVersion = doc.version_id as string;
      expect(getApp(appId).app.active_version_id).toBe(firstVersion);
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_002
    it('deploys a changed page with --app and no --activate as a second version, the first stays live', () => {
      writeFileSync(join(workDir, 'second.html'), secondHtml);

      const { result, doc } = hostedJson<DeployDoc>(['deploy', 'second.html', '--app', appId]);

      expect(result.status, output(result)).toBe(0);
      expect(doc.status).toBe('accepted');
      expect(doc.activated).toBe(false);
      expect(doc.app_id).toBe(appId);
      expect(doc.version_id).toEqual(expect.any(String));
      expect(doc.version_id).not.toBe(firstVersion);
      secondVersion = doc.version_id as string;
      const details = getApp(appId);
      expect(details.app.active_version_id).toBe(firstVersion);
      expect(details.versions.map((v) => v.id)).toContain(secondVersion);
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_002
    it('activates the second version and `get` shows it as the active one', () => {
      const result = hosted(['activate', appId, secondVersion]);

      expect(result.status, output(result)).toBe(0);
      expect(result.stdout).toContain(`Version ${secondVersion} of app ${appId} is live.`);
      expect(getApp(appId).app.active_version_id).toBe(secondVersion);
    }, FLOW_TIMEOUT);

    /** Download the live version into `downloads/`; the working directory is the only place the CLI writes. */
    function downloadLive(): { result: CliResult; doc: DownloadDoc } {
      mkdirSync(join(workDir, 'downloads'), { recursive: true });
      return hostedJson<DownloadDoc>(['download', appId, '--output', 'downloads']);
    }

    /**
     * Body of an expected-failure test. Only the missing-route refusal may escape: any other failure (a
     * crashed CLI, no JSON, a later redeploy or list step) is caught and the body returns, so the test
     * passes and `it.fails` reports it instead of counting it as the known issue.
     */
    function failsOnlyWithoutDownloadRoute(body: () => void): void {
      try {
        body();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes(NO_DOWNLOAD_ROUTE_ERROR)) throw error;
      }
    }

    // Known issue: the lab backend has no hosted-app download route. This expected failure is fixed in a
    // separate ticket; drop it.fails when the route ships.
    // @case manage-hosted-apps-sdk-codemie_TC_002
    it.fails('downloads the live version back byte for byte', () => {
      failsOnlyWithoutDownloadRoute(() => {
        const { result, doc } = downloadLive();

        expect(result.status, output(result)).toBe(0);
        expect(doc.app_id).toBe(appId);
        expect(doc.path).toEqual(expect.any(String));
        expect(readFileSync(doc.path as string, 'utf-8')).toBe(secondHtml);
        expect(doc.bytes).toBe(Buffer.byteLength(secondHtml));
      });
    }, FLOW_TIMEOUT);

    // Known issue: the lab backend has no hosted-app download route. This expected failure is fixed in a
    // separate ticket; drop it.fails when the route ships.
    // @case manage-hosted-apps-sdk-codemie_TC_002
    it.fails('deploys the edited download with --app as a third version of the same app, not a new app', () => {
      failsOnlyWithoutDownloadRoute(() => {
        const download = downloadLive();
        expect(download.result.status, output(download.result)).toBe(0);
        writeFileSync(join(workDir, 'edited.html'), `${readFileSync(download.doc.path as string, 'utf-8')}<!-- edited after download -->\n`);

        const { result, doc } = hostedJson<DeployDoc>(['deploy', 'edited.html', '--app', appId]);

        expect(result.status, output(result)).toBe(0);
        expect(doc.status).toBe('accepted');
        expect(doc.app_id).toBe(appId);
        expect([firstVersion, secondVersion]).not.toContain(doc.version_id);
        expect(getApp(appId).versions.map((v) => v.sequence).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        const { doc: listed } = hostedJson<ListDoc>(['list', '--scope', 'mine', '--search', name]);
        expect(listed.items.filter((row) => row.name === name).map((row) => row.id)).toEqual([appId]);
      });
    }, FLOW_TIMEOUT);
  });

  // ── TC-003: list, search, get, edit, delete ────────────────────────────────────────────────────
  describe('TC-003 - list, search, get, edit and delete an app with JSON output', () => {
    const name = `${NAME_PREFIX}-list-${RUN_SUFFIX}`;
    const renamed = `${NAME_PREFIX}-edited-${RUN_SUFFIX}`;
    let appId: string;
    let versionId: string;

    beforeAll(() => {
      ({ appId, versionId } = deployNewApp(name, 'catalog.html', pageHtml('catalog')));
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_003
    it.each(['mine', 'project'])('list --scope %s --search finds the app with its id, name, project, creator and active version', (scope) => {
      const { result, doc } = hostedJson<ListDoc>(['list', '--scope', scope, '--search', name]);

      expect(result.status, output(result)).toBe(0);
      const row = doc.items.find((item) => item.id === appId);
      expect(row, `app ${appId} missing from: ${result.stdout}`).toBeDefined();
      expect(row).toMatchObject({
        id: appId,
        name,
        project,
        active_version_id: versionId,
        has_active_version: true,
      });
      expect(row?.creator).toEqual(expect.any(String));
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_003
    it('get shows the version with its validation state and the etag', () => {
      const details = getApp(appId);

      expect(details.app.name).toBe(name);
      expect(details.etag).toEqual(expect.any(String));
      expect(details.versions).toHaveLength(1);
      expect(details.versions[0]).toMatchObject({ id: versionId, sequence: 1, validation_state: 'accepted' });
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_003
    it('update --name changes the name and says so', () => {
      const { result, doc } = hostedJson<UpdateDoc>(['update', appId, '--name', renamed]);

      expect(result.status, output(result)).toBe(0);
      expect(doc).toMatchObject({ app_id: appId, updated: true });
      expect(getApp(appId).app.name).toBe(renamed);
      const { doc: listed } = hostedJson<ListDoc>(['list', '--scope', 'mine', '--search', renamed]);
      expect(listed.items.map((item) => item.id)).toContain(appId);
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_003
    it('delete removes the app: it is no longer listed and `get` fails', () => {
      const deleted = hosted(['delete', appId]);

      expect(deleted.status, output(deleted)).toBe(0);
      expect(deleted.stdout).toContain(`Deleted app ${appId}.`);
      createdApps.delete(appId);
      const { doc: listed } = hostedJson<ListDoc>(['list', '--scope', 'mine', '--search', renamed]);
      expect(listed.items.map((item) => item.id)).not.toContain(appId);
      expect(hosted(['get', appId]).status).toBe(1);
    }, FLOW_TIMEOUT);
  });

  // ── TC-004: stale etag ─────────────────────────────────────────────────────────────────────────
  describe('TC-004 - update with a stale revision overwrites nothing and says to re-read', () => {
    const name = `${NAME_PREFIX}-etag-${RUN_SUFFIX}`;
    const nameA = `${NAME_PREFIX}-etag-a-${RUN_SUFFIX}`;
    const nameB = `${NAME_PREFIX}-etag-b-${RUN_SUFFIX}`;
    let appId: string;

    beforeAll(() => {
      ({ appId } = deployNewApp(name, 'etag.html', pageHtml('etag')));
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_004
    it('an update without --etag succeeds and moves the etag; the same update with the old etag is refused', () => {
      const staleEtag = getApp(appId).etag;
      expect(staleEtag).toEqual(expect.any(String));

      const first = hostedJson<UpdateDoc>(['update', appId, '--name', nameA]);
      expect(first.result.status, output(first.result)).toBe(0);
      expect(first.doc.updated).toBe(true);
      expect(first.doc.etag).toEqual(expect.any(String));
      expect(first.doc.etag).not.toBe(staleEtag);

      const stale = hostedJson<ErrorDoc>(['update', appId, '--name', nameB, '--etag', staleEtag as string]);

      expect(stale.result.status, output(stale.result)).toBe(1);
      expect(stale.doc.status).toBe('error');
      expect(stale.doc.error).toBe(
        `The app changed since you last read it. Re-read it with "codemie sdk hosted-apps get ${appId}" and try again.`,
      );
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_004
    it('the refused update changed nothing: the name is still the one set by the first update', () => {
      expect(getApp(appId).app.name).toBe(nameA);
    }, FLOW_TIMEOUT);
  });

  // ── TC-005: a build the platform rejects ───────────────────────────────────────────────────────
  describe('TC-005 - a rejected build exits non-zero, is not live, and its original cannot be downloaded', () => {
    const name = `${NAME_PREFIX}-rejected-${RUN_SUFFIX}`;
    let appId: string;
    let badVersion: string;
    let deployResult: CliResult;
    let deployDoc: DeployDoc;

    beforeAll(() => {
      // assumed: the local checks pass a folder holding an executable and the platform refuses it
      // after upload ("browser build files only"); which type it refuses is not stated anywhere.
      mkdirSync(join(workDir, 'bad-site'), { recursive: true });
      writeFileSync(join(workDir, 'bad-site', 'index.html'), pageHtml('bad site'));
      writeFileSync(join(workDir, 'bad-site', 'payload.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));

      ({ result: deployResult, doc: deployDoc } = hostedJson<DeployDoc>([
        'deploy', 'bad-site', '--name', name, '--description', DESCRIPTION, '--project', project, '--activate',
      ]));
      appId = trackApp(deployDoc.app_id, deployResult);
      badVersion = deployDoc.version_id as string;
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_005
    it('exits 1 with status failed or rejected and lists each reason', () => {
      expect(deployResult.status, output(deployResult)).toBe(1);
      expect(['failed', 'rejected']).toContain(deployDoc.status);
      expect(deployDoc.reasons?.length ?? 0).toBeGreaterThan(0);
      expect(deployResult.stderr).toMatch(/Version \S+ of app \S+ (failed the checks|was rejected by the checks)/);
      for (const reason of deployDoc.reasons ?? []) {
        expect(deployResult.stderr).toContain(`- ${reason}`);
      }
    });

    // @case manage-hosted-apps-sdk-codemie_TC_005
    it('leaves the app with no live version even though --activate was given', () => {
      const details = getApp(appId);

      expect(details.app.has_active_version).toBe(false);
      expect(details.app.active_version_id ?? null).toBeNull();
      const version = details.versions.find((v) => v.id === badVersion);
      expect(version?.validation_state).toBe(deployDoc.status);
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_005
    it('refuses to download the rejected version and writes no file', () => {
      mkdirSync(join(workDir, 'rejected-downloads'), { recursive: true });

      const { result, doc } = hostedJson<DownloadDoc>(['download', appId, '--version', badVersion, '--output', 'rejected-downloads']);

      expect(result.status, output(result)).not.toBe(0);
      expect(doc.path).toBeNull();
      // A server with no download route refuses with its own sentence before the per-version refusal is reached.
      const refusal = doc.error ?? '';
      expect(refusal.includes(NO_DOWNLOAD_ROUTE_ERROR) || /cannot be downloaded/.test(refusal), output(result)).toBe(true);
      expect(readdirSync(join(workDir, 'rejected-downloads'))).toEqual([]);
    }, FLOW_TIMEOUT);
  });

  // ── TC-006: cookie writes that are not from the UI or the CLI marker ────────────────────────────
  describe('TC-006 - cookie writes that do not come from the CodeMie UI or the CLI marker are refused', () => {
    const name = `${NAME_PREFIX}-csrf-${RUN_SUFFIX}`;
    let appId: string;
    let shareUrl: string;
    let cookieHeader: string;
    let verifyTls: boolean;
    let hostedContentOrigin: string;
    const attackerOrigin = 'https://attacker.example';

    /** One cookie-carrying JSON write to the share route; the guard answers before the service runs. */
    function postShare(extraHeaders: Record<string, string>): Promise<{ status: number; body: string }> {
      const url = new URL(shareUrl);
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const payload = JSON.stringify({ user_ids: [`autotest-nobody-${RUN_SUFFIX}`] });
      return new Promise((resolvePromise, reject) => {
        const req = send(
          url,
          {
            method: 'POST',
            rejectUnauthorized: verifyTls,
            headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extraHeaders },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
    }

    /** The platform's error code: `{ error: { details: { code } } }`. */
    function errorCode(body: string): string | undefined {
      try {
        return (JSON.parse(body) as { error?: { details?: { code?: string } } }).error?.details?.code;
      } catch {
        return undefined;
      }
    }

    beforeAll(async () => {
      verifyTls = isTlsVerificationEnabled();
      const auth = await resolveSSOAuthForUrl(getCodemieTestUrl());
      if (!auth || auth.type !== 'cookie') throw new Error('TC-006 needs the stored SSO cookies; run: codemie profile login');
      cookieHeader = auth.authValue;

      const capabilities = await sdkClient.hostedApplications.capabilities();
      const content = (capabilities.launch_policy as { content?: { scheme?: string; registrable_domain?: string; port?: number | null } } | null | undefined)
        ?.content;
      if (!content?.scheme || !content.registrable_domain) throw new Error('The platform published no hosted-content domain');
      const port = content.port ? `:${content.port}` : '';
      hostedContentOrigin = `${content.scheme}://v-${'0'.repeat(32)}.${content.registrable_domain}${port}`;

      writeFileSync(join(workDir, 'csrf.html'), pageHtml('csrf'));
      const { result, doc } = hostedJson<DeployDoc>([
        'deploy', 'csrf.html', '--name', name, '--description', DESCRIPTION, '--project', project,
      ]);
      appId = trackApp(doc.app_id, result);
      shareUrl = `${auth.apiUrl}/v1/hosted-applications/${appId}/share`;
    }, FLOW_TIMEOUT);

    const refusedWrites: Array<[label: string, headers: () => Record<string, string>]> = [
      ['Origin is the hosted-content domain', () => ({ Origin: hostedContentOrigin })],
      ['Origin is an attacker origin', () => ({ Origin: attackerOrigin })],
      ['no Origin and no client marker', () => ({})],
      ['X-CodeMie-Client is not codemie-cli', () => ({ [CLI_MARKER_HEADER]: 'other' })],
      ['Sec-Fetch-Site is present next to the marker', () => ({ [CLI_MARKER_HEADER]: CLI_MARKER_VALUE, 'Sec-Fetch-Site': 'cross-site' })],
      ['an attacker Origin is sent next to the marker', () => ({ [CLI_MARKER_HEADER]: CLI_MARKER_VALUE, Origin: attackerOrigin })],
    ];

    // @case manage-hosted-apps-sdk-codemie_TC_006
    it.each(refusedWrites)('refuses the write with 403 CSRF_REJECTED when %s', async (_label, headers) => {
      const res = await postShare(headers());

      expect(res.status, res.body).toBe(403);
      expect(errorCode(res.body), res.body).toBe('CSRF_REJECTED');
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_006
    it('lets the write past the guard with the CLI marker, JSON content type and no Sec-Fetch-Site (control)', async () => {
      const res = await postShare({ [CLI_MARKER_HEADER]: CLI_MARKER_VALUE });

      expect(errorCode(res.body), res.body).not.toBe('CSRF_REJECTED');
      expect(res.status, res.body).not.toBe(415);
    }, FLOW_TIMEOUT);
  });

  // ── TC-007: a build that needs a site-root / entry choice ─────────────────────────────────────
  describe('TC-007 - a build needing a site-root or entry choice stops, continues without a new upload, and --spa sets routing', () => {
    const name = `${NAME_PREFIX}-roots-${RUN_SUFFIX}`;
    let appId: string;
    let versionId: string;
    let first: { result: CliResult; doc: DeployDoc };

    beforeAll(() => {
      // assumed: two folders that each hold an index.html make the platform ask which one is the site.
      for (const dir of ['alpha', 'beta']) {
        mkdirSync(join(workDir, 'two-sites', dir), { recursive: true });
        writeFileSync(join(workDir, 'two-sites', dir, 'index.html'), pageHtml(`site ${dir}`));
      }
      first = hostedJson<DeployDoc>(['deploy', 'two-sites', '--name', name, '--description', DESCRIPTION, '--project', project]);
      appId = trackApp(first.doc.app_id, first.result);
      versionId = first.doc.version_id as string;
    }, FLOW_TIMEOUT);

    // @case manage-hosted-apps-sdk-codemie_TC_007
    it('stops with exit 1, lists the site roots and entry pages, and names the started version', () => {
      expect(first.result.status, output(first.result)).toBe(1);
      expect(first.doc.status).toBe('awaiting_configuration');
      expect(first.doc.roots?.length ?? 0).toBeGreaterThanOrEqual(2);
      expect(first.doc.entries?.length ?? 0).toBeGreaterThanOrEqual(2);
      expect(first.result.stderr).toContain('Site roots found:');
      expect(first.result.stderr).toContain('Entry pages found:');
      expect(first.result.stderr).toContain(`--version ${versionId}`);
      expect(versionId).toEqual(expect.any(String));
    });

    // @case manage-hosted-apps-sdk-codemie_TC_007
    it('continues the same version with --site-root, --entry and --spa, and makes it live with single-page routing', () => {
      const root = (first.doc.roots as string[]).find((r) => r !== '') ?? '';
      const entries = first.doc.entries as string[];
      // The platform may list entry pages relative to the site root, so fall back to the first one.
      const entry = entries.find((e) => (root === '' ? true : e.startsWith(`${root}/`))) ?? entries[0];
      if (!entry) throw new Error(`The platform listed no entry page: ${JSON.stringify(first.doc)}`);

      const { result, doc } = hostedJson<DeployDoc>([
        'deploy', '--app', appId, '--version', versionId, '--site-root', root === '' ? '.' : root, '--entry', entry, '--spa', '--activate',
      ]);

      expect(result.status, output(result)).toBe(0);
      expect(doc.status).toBe('accepted');
      expect(doc.app_id).toBe(appId);
      expect(doc.version_id).toBe(versionId);
      expect(doc.activated).toBe(true);

      const details = getApp(appId);
      expect(details.versions.map((v) => v.id)).toEqual([versionId]);
      expect(details.app.active_version_id).toBe(versionId);
      const version = details.versions[0];
      expect(version.accepted?.routing_mode ?? version.requested_configuration?.routing_mode).toBe('spa_history');
    }, FLOW_TIMEOUT);
  });
});
