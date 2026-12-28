/**
 * Consent revoke stops only personal-subscription sessions — CLI contract tests
 *
 * The project consent covers Claude Code sessions paid with a personal Claude subscription. `codemie proxy analytics
 * consent revoke` must stop those sessions and delete their queued data, and leave alone a work-funded session of the
 * same project (a work key through the CodeMie model route), which reports with no consent at all.
 *
 * Drives the built `bin/codemie.js proxy connect`, `proxy analytics consent grant|revoke` and
 * `hook --agent claude-code-otlp`, and the real detached proxy daemon, in isolated temp homes against a local mock
 * backend. No network, no LLM.
 *
 * Requires dist/ built. Run: npx vitest run --project cli tests/integration/analytics-consent-revoke-work-sessions.test.ts
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describeRun, snapshotDir } from '../helpers/isolated-cli.js';
import { deliveredHookEvents, startMockBackend, type MockBackend } from '../helpers/mock-codemie-backend.js';
import {
  DAEMON_DIST,
  createAnalyticsHomes,
  disposeAnalyticsHomes,
  runAnalyticsCli,
  runHook,
  storeSsoLogin,
  waitFor,
  writeGlobalConfig,
  type AnalyticsHomes,
  type AnalyticsRunOptions,
} from '../helpers/analytics-cli-home.js';

const PROFILE = 'sso-profile';
const PROJECT = 'consent-revoke-project';
// Claude Code session ids are UUIDs.
const SUBSCRIPTION_SESSION = '0b6a3f52-8c1e-4d7a-9e2b-5c4f1a7d3e86';
const WORK_SESSION = 'c3e9d1a4-2f7b-4a8c-b6d5-8e1f0a2c4b97';
// A fixed fake cookie (not a real credential).
const COOKIE = { _oauth2_proxy: 'consent-revoke-session-cookie' };
const OWNER = {
  userId: 'owner-id',
  name: 'Session Owner',
  username: 'owner-login',
  email: 'owner@example.com',
  applications: [PROJECT],
  applications_admin: [],
};
const DELIVERY_TIMEOUT_MS = 45_000;
// Delivery ticks every 3 s (OTLP_SEND_INTERVAL_MINUTES in the hook environment): several pass in this window.
const SEVERAL_TICKS_MS = 10_000;
// Chains CLI and hook processes and waits on the daemon's delivery, so it outlives the `cli` project's 30s default.
const TEST_TIMEOUT_MS = DELIVERY_TIMEOUT_MS * 2 + SEVERAL_TICKS_MS + 90_000;

/** A native Claude Code session paid with the saved Claude subscription login: no key, no endpoint override. */
const SUBSCRIPTION: AnalyticsRunOptions = {};

/** A native Claude Code session paid with a work key through the profile's CodeMie model route. */
const workKey = (apiUrl: string): AnalyticsRunOptions => ({
  env: { ANTHROPIC_BASE_URL: apiUrl, ANTHROPIC_AUTH_TOKEN: 'work-key-placeholder' },
});

/** The prompts of `sessionId` the backend received. */
function promptsOf(backend: MockBackend, sessionId: string): unknown[] {
  return deliveredHookEvents(backend)
    .filter((e) => e.session_id === sessionId && e.hook_event_name === 'UserPromptSubmit')
    .map((e) => e.prompt);
}

/** The reason of the stop marker of `sessionId`'s evidence record, if it has one. */
function stopReason(home: AnalyticsHomes, sessionId: string): string | undefined {
  const dir = join(home.codemieHome, 'analytics', 'state', 'evidence');
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.stop.json'))) {
    const marker = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as { session_id?: string; reason?: string };
    if (marker.session_id === sessionId) return marker.reason;
  }
  return undefined;
}

/** The funding route the session's evidence record froze at its first hook. */
function fundingRoute(home: AnalyticsHomes, sessionId: string): unknown {
  const dir = join(home.codemieHome, 'analytics', 'state', 'evidence');
  for (const name of readdirSync(dir).filter((n) => /^[0-9a-f]+\.json$/.test(n))) {
    const record = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as { session_id?: string; funding_route?: unknown };
    if (record.session_id === sessionId) return record.funding_route;
  }
  return undefined;
}

/** The spool files of `sessionId` at the spool root or in a destination segment. */
function spoolFiles(home: AnalyticsHomes, sessionId: string): string[] {
  const root = join(home.codemieHome, 'proxy', 'otlp-spool');
  if (!existsSync(root)) return [];
  return snapshotDir(root)
    .filter((entry) => entry.includes(':'))
    .map((entry) => entry.slice(0, entry.lastIndexOf(':')))
    .filter((path) => basename(path).startsWith(`${sessionId}.`) && !path.endsWith('.destination.json'));
}

describe.skipIf(!existsSync(DAEMON_DIST))('consent revoke and work-funded sessions', () => {
  const homes: AnalyticsHomes[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) disposeAnalyticsHomes(home);
    for (const close of closers.splice(0)) await close();
  });

  // The regression: the revoke stopped every session that froze the consent, whatever paid for it, and
  // deleted the queued data of a work-funded session.
  it(
    'stops the subscription session and keeps reporting the work-funded session of the same project',
    async () => {
      const backend = await startMockBackend(OWNER);
      closers.push(backend.close);
      const home = createAnalyticsHomes(homes);
      writeGlobalConfig(home, PROFILE, {
        [PROFILE]: { baseUrl: backend.url, codeMieUrl: backend.url, codeMieProject: PROJECT },
      });
      storeSsoLogin(home, backend.url, COOKIE);

      const connect = await runAnalyticsCli(home, ['proxy', 'connect', '--claude-otlp', '--yes', '--profile', PROFILE], { timeoutMs: 60_000 });
      expect(connect.status, describeRun(connect)).toBe(0);
      const grant = await runAnalyticsCli(home, ['proxy', 'analytics', 'consent', 'grant', '--yes']);
      expect(grant.status, describeRun(grant)).toBe(0);

      // Both sessions run while the consent stands, and both are reported.
      for (const [sessionId, options] of [
        [SUBSCRIPTION_SESSION, SUBSCRIPTION],
        [WORK_SESSION, workKey(backend.url)],
      ] as const) {
        for (const event of [
          { hook_event_name: 'SessionStart', source: 'startup' },
          { hook_event_name: 'UserPromptSubmit', prompt: 'Before the revoke.' },
        ]) {
          const run = await runHook(home, sessionId, event, options);
          expect(run.status, describeRun(run)).toBe(0);
          expect(run.stdout).toBe('');
        }
      }
      expect(fundingRoute(home, SUBSCRIPTION_SESSION)).toBe('subscription');
      expect(fundingRoute(home, WORK_SESSION)).toBe('api_based');
      await waitFor(
        () => (promptsOf(backend, SUBSCRIPTION_SESSION).length > 0 && promptsOf(backend, WORK_SESSION).length > 0 ? true : undefined),
        DELIVERY_TIMEOUT_MS,
        'both sessions to be reported while the consent stands'
      );

      const revoke = await runAnalyticsCli(home, ['proxy', 'analytics', 'consent', 'revoke']);
      expect(revoke.status, describeRun(revoke)).toBe(0);
      expect(revoke.stdout).toContain(`Consent withdrawn for project ${PROJECT}`);

      // The subscription session stops and its queued data is deleted; the work-funded one is untouched.
      expect(stopReason(home, SUBSCRIPTION_SESSION)).toBe('consent_revoked');
      expect(spoolFiles(home, SUBSCRIPTION_SESSION)).toEqual([]);
      expect(stopReason(home, WORK_SESSION)).toBeUndefined();

      // Both sessions go on; only the work-funded one is still reported.
      await runHook(home, SUBSCRIPTION_SESSION, { hook_event_name: 'UserPromptSubmit', prompt: 'After the revoke.' }, SUBSCRIPTION);
      const work = await runHook(home, WORK_SESSION, { hook_event_name: 'UserPromptSubmit', prompt: 'After the revoke.' }, workKey(backend.url));
      expect(work.status, describeRun(work)).toBe(0);
      expect(work.stdout).toBe('');
      await waitFor(
        () => (promptsOf(backend, WORK_SESSION).includes('After the revoke.') ? true : undefined),
        DELIVERY_TIMEOUT_MS,
        'the work-funded session\'s prompt after the revoke to be reported'
      );
      await new Promise((r) => setTimeout(r, SEVERAL_TICKS_MS));
      expect(promptsOf(backend, SUBSCRIPTION_SESSION)).not.toContain('After the revoke.');
      expect(stopReason(home, WORK_SESSION)).toBeUndefined();
      for (const request of backend.requests.filter((r) => r.method === 'POST' && r.body.includes(WORK_SESSION))) {
        expect(request.project).toBe(PROJECT);
      }
    },
    TEST_TIMEOUT_MS
  );
});
