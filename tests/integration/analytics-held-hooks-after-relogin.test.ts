/**
 * Hook events held while the login was unusable are sent after sign-in — CLI contract tests
 *
 * `codemie proxy connect --claude-otlp` saves a background destination. A native Claude Code hook that cannot use the
 * destination's login (it has expired) holds its batch under `analytics/state/owner-pending/`. Once a usable login is
 * stored, the proxy daemon must replay the batch into the destination's spool segment and send it to the destination's
 * project, instead of holding the session as `analytics_endpoint_mismatch` until it is dropped after 24 hours.
 *
 * Drives the built `bin/codemie.js proxy connect` and `hook --agent claude-code-otlp`, and the real detached proxy daemon,
 * in isolated temp homes against a local mock backend. The logins are written to the credential store the way
 * `codemie profile login` saves them. No network, no LLM.
 *
 * Requires dist/ built. Run: npx vitest run --project cli tests/integration/analytics-held-hooks-after-relogin.test.ts
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeRun, snapshotDir } from '../helpers/isolated-cli.js';
import { deliveredHookEvents, startMockBackend, type HookEvent } from '../helpers/mock-codemie-backend.js';
import {
  DAEMON_DIST,
  createAnalyticsHomes,
  disposeAnalyticsHomes,
  fileLog,
  runAnalyticsCli,
  runHook,
  storeSsoLogin,
  waitFor,
  writeGlobalConfig,
  type AnalyticsHomes,
} from '../helpers/analytics-cli-home.js';

const PROFILE = 'sso-profile';
const PROJECT = 'held-hooks-project';
// Claude Code session ids are UUIDs.
const SESSION_ID = '5f0c2a8e-6b1d-4c3e-9a7f-2d4b8e1c6a90';
// A fixed fake cookie (not a real credential). A login's expiry is enforced only when it carries an access token.
const COOKIE = { codemie_access_token: 'held-hooks-access-token' };
const OWNER = {
  userId: 'owner-id',
  name: 'Session Owner',
  username: 'owner-login',
  email: 'owner@example.com',
  applications: [PROJECT],
  applications_admin: [],
};
const DELIVERY_TIMEOUT_MS = 45_000;
// Chains CLI and hook processes and a wait on the daemon's delivery, so it outlives the `cli` project's 30s default.
const TEST_TIMEOUT_MS = DELIVERY_TIMEOUT_MS + 90_000;
/** A native Claude Code session paid with a work key through the profile's CodeMie model route: sent with no consent question. */
const workSession = (apiUrl: string) => ({ env: { ANTHROPIC_BASE_URL: apiUrl, ANTHROPIC_AUTH_TOKEN: 'work-key-placeholder' } });

/** The files under `dir` (paths relative to it); empty when it does not exist. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return snapshotDir(dir)
    .filter((entry) => entry.includes(':'))
    .map((entry) => entry.slice(0, entry.lastIndexOf(':')));
}

describe.skipIf(!existsSync(DAEMON_DIST))('hook events held while the login was unusable', () => {
  const homes: AnalyticsHomes[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) disposeAnalyticsHomes(home);
    for (const close of closers.splice(0)) await close();
  });

  // The regression: the replayed batch had no destination record, so the session was held as
  // `analytics_endpoint_mismatch` and its hook events were never sent; its OTel went through.
  it(
    'sends the held hook events to the saved destination once the expired login is renewed',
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
      const stored = JSON.parse(readFileSync(join(home.codemieHome, 'background-destination.json'), 'utf-8')) as { project?: string };
      expect(stored.project).toBe(PROJECT);

      // The login expires; a native session runs meanwhile. Its prompt hook would start a browser sign-in, so the
      // session is stood in for by the hooks that run no sign-in: its start and its end of turn.
      storeSsoLogin(home, backend.url, COOKIE, Date.now() - 60_000);
      for (const event of [
        { hook_event_name: 'SessionStart', source: 'startup' },
        { hook_event_name: 'Stop', stop_hook_active: false },
      ]) {
        const run = await runHook(home, SESSION_ID, event, workSession(backend.url));
        expect(run.status, describeRun(run)).toBe(0);
        expect(run.stdout).toBe('');
      }
      const held = filesUnder(join(home.codemieHome, 'analytics', 'state', 'owner-pending'));
      expect(held.length, 'the hook held its batch for the login').toBeGreaterThan(0);
      expect(deliveredHookEvents(backend).filter((e) => e.session_id === SESSION_ID)).toEqual([]);

      // The user signs in again.
      storeSsoLogin(home, backend.url, COOKIE);

      const delivered = await waitFor(
        () => {
          const events = deliveredHookEvents(backend).filter((e) => e.session_id === SESSION_ID);
          return events.some((e) => e.hook_event_name === 'Stop') ? events : undefined;
        },
        DELIVERY_TIMEOUT_MS,
        'the held hook events to reach the backend after sign-in'
      );
      expect(delivered.map((e: HookEvent) => e.hook_event_name)).toEqual(expect.arrayContaining(['SessionStart', 'Stop']));
      for (const request of backend.requests.filter((r) => r.method === 'POST' && r.body.includes(SESSION_ID))) {
        expect(request.project).toBe(PROJECT);
      }
      const spool = join(home.codemieHome, 'proxy', 'otlp-spool');
      for (const status of filesUnder(spool).filter((path) => path.endsWith('.status'))) {
        expect(readFileSync(join(spool, status), 'utf-8')).not.toContain('analytics_endpoint_mismatch');
      }
      expect(fileLog(home)).not.toContain('analytics endpoint does not match the credential identity');
    },
    TEST_TIMEOUT_MS
  );
});
