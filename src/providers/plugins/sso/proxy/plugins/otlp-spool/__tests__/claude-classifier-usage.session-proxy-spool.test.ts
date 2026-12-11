/**
 * Non-mocked spool test for the EPMCDME-18309 #956 fix-up: a session proxy's own classifier-usage
 * reads/writes must land in its destination's segment, not the spool root a background daemon
 * uses — real files in a temp spool root, no `vi.mock`.
 * @group unit
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionAnalyticsDestination } from '../../../proxy-types.js';

const DESTINATION: SessionAnalyticsDestination = {
  project: 'p1',
  environmentUrl: 'https://env.example.com',
  owner: 'owner@example.com',
};

let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'classifier-usage-session-proxy-'));
  const { useSpoolRoot } = await import('../spool-paths.js');
  useSpoolRoot(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('a hook record written by the real intake for a session-proxy destination resolves cwd from that same segment, not the root', async () => {
  const { withSessionSegment } = await import('../session-destination.js');
  const { appendSpool } = await import('../spool-io.js');
  const { resolveSessionCwd, invalidateSessionHookFieldsCache } = await import('../../claude-classifier-usage.cwd.js');

  const sessionId = 'sp-session-1';
  const hookLine = JSON.stringify({ agentName: 'claude', hookEvent: JSON.stringify({ type: 'agent.session.start', session_id: sessionId, cwd: '/repo/proj', user_email: 'dev@x.com' }) });

  // Written exactly as OtlpIntake.handleHooks writes it: inside the destination's claimed segment.
  await withSessionSegment(sessionId, DESTINATION, () => appendSpool(sessionId, 'hooks', hookLine + '\n'));

  await expect(resolveSessionCwd(sessionId, DESTINATION)).resolves.toBe('/repo/proj');
  // The process cache keys on sessionId alone (one process always passes the same destination for a
  // given session in production); dropped here only so this same sessionId's root read below is a real
  // disk read, proving segment isolation rather than replaying the segment read's cached result.
  invalidateSessionHookFieldsCache(sessionId);
  // The root spool (no destination — the background daemon's view) sees nothing: segments are isolated.
  await expect(resolveSessionCwd(sessionId, undefined)).resolves.toBeUndefined();
});

it('a classifier-usage event forwarded into the session-proxy destination lands in the same segment and the same session file as the hooks that preceded it', async () => {
  const { withSessionSegment } = await import('../session-destination.js');
  const { appendSpool } = await import('../spool-io.js');
  const { listHookRecords } = await import('../copilot-usage-spool.js');
  const { isClassifierUsageRecorded } = await import('../../claude-classifier-usage.record.js');

  const sessionId = 'sp-session-2';
  const startLine = JSON.stringify({ agentName: 'claude', hookEvent: JSON.stringify({ type: 'agent.session.start', session_id: sessionId, cwd: '/repo/proj' }) });
  const usageLine = JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify({ type: 'agent.usage.request', session_id: sessionId, is_classifier_call: true, request_id: 'req-1' }) });

  await withSessionSegment(sessionId, DESTINATION, () => appendSpool(sessionId, 'hooks', startLine + '\n'));
  // The classifier plugin's own delivery for a session-proxy launch: the same segment the hooks landed in,
  // via the same write path (appendSpool) the daemon's intake uses for every hook batch.
  await withSessionSegment(sessionId, DESTINATION, () => appendSpool(sessionId, 'hooks', usageLine + '\n'));

  await expect(isClassifierUsageRecorded(sessionId, 'req-1', DESTINATION)).resolves.toBe(true);
  // Not visible at the root: proves the write actually went into the segment, not past it.
  await expect(isClassifierUsageRecorded(sessionId, 'req-1', undefined)).resolves.toBe(false);

  const records = await withSessionSegment(sessionId, DESTINATION, () => listHookRecords(sessionId));
  expect(records).toHaveLength(2);
  expect(records.map((r) => r.type)).toEqual(['agent.session.start', 'agent.usage.request']);
});

it('SessionProxyPolicy tracks a session-proxy launch regardless of the project-exclusion gate — an "excluded folder" cwd is still recorded', async () => {
  const { evaluateClaudeAnalyticsGate } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js');
  const { SessionProxyPolicy } = await import('@/agents/core/collection-policy.js');

  // No preferences file exists in this sandboxed home, so the ordinary (no-policy) gate would read the
  // default "no exclusions, allowlist unresolved with no cwd" rule — unrelated to the point being proven
  // here, which is that SessionProxyPolicy short-circuits before any of that is even read.
  const excludedLookingCwd = '/definitely/not/a/real/excluded/project';
  const decision = await evaluateClaudeAnalyticsGate(excludedLookingCwd, new SessionProxyPolicy());

  expect(decision).toEqual({ tracked: true, reason: 'tracked' });
});

it('with no destination (the pre-#956 background path, or an SSO launch whose owner never resolved) reads and writes stay at the spool root as before', async () => {
  const { withSessionSegment } = await import('../session-destination.js');
  const { appendSpool } = await import('../spool-io.js');
  const { resolveSessionCwd, invalidateSessionHookFieldsCache } = await import('../../claude-classifier-usage.cwd.js');

  const sessionId = 'sp-session-3';
  const hookLine = JSON.stringify({ agentName: 'claude', hookEvent: JSON.stringify({ type: 'agent.session.start', session_id: sessionId, cwd: '/repo/root-path' }) });

  // undefined destination: withSessionSegment is a no-op, exactly the old root-spool behaviour.
  await withSessionSegment(sessionId, undefined, () => appendSpool(sessionId, 'hooks', hookLine + '\n'));

  await expect(resolveSessionCwd(sessionId, undefined)).resolves.toBe('/repo/root-path');
  invalidateSessionHookFieldsCache(sessionId); // see the comment in the segment-isolation test above
  // A segment lookup for the same session finds nothing: the root write never leaked into any segment.
  await expect(resolveSessionCwd(sessionId, DESTINATION)).resolves.toBeUndefined();
});
