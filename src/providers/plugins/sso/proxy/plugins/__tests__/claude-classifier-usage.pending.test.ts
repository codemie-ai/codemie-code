/**
 * In-memory pending-queue for classifier-usage records awaiting a resolvable `cwd`.
 *
 * Re-resolution is always triggered by an external caller (wired in a later task) — this
 * module has no timer of its own. These tests cover: holding an entry, independent per-entry
 * resolution within a session, fail-closed drops on session-end/age-bound/gate-untracked/
 * already-recorded, and the purely synchronous nature of session-end expiry.
 * @group unit
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../claude-classifier-usage.cwd.js');
vi.mock('../claude-classifier-usage.record.js');
vi.mock('../otlp-spool/copilot-usage-spool.js');
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js');
vi.mock('@/agents/plugins/utils.js');

import { resolveSessionHookFields, resolveSessionCwd } from '../claude-classifier-usage.cwd.js';
import { isClassifierUsageRecorded } from '../claude-classifier-usage.record.js';
import { listHookRecords } from '../otlp-spool/copilot-usage-spool.js';
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import {
  holdPendingClassifierUsage,
  holdUndeliveredClassifierUsage,
  hasPendingClassifierUsage,
  resolvePendingClassifierUsageForSession,
  expirePendingClassifierUsageAtSessionEnd,
} from '../claude-classifier-usage.pending.js';

describe('claude-classifier-usage.pending', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveSessionHookFields).mockResolvedValue({});
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(false);
    vi.mocked(forwardOtlpEventsToSpool).mockResolvedValue(true);
  });

  it('test 1: unresolved cwd and no session-end — entry stays pending, no forward', async () => {
    const event1 = { foo: 'bar' };
    holdPendingClassifierUsage('s1', 'req_1', event1);

    vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
    vi.mocked(listHookRecords).mockResolvedValue([]);

    await resolvePendingClassifierUsageForSession('s1');

    expect(hasPendingClassifierUsage('s1')).toBe(true);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('test 2: cwd resolves + tracked + not recorded — forwards exactly once, then nothing left to resolve', async () => {
    const event1 = { foo: 'bar' };
    holdPendingClassifierUsage('s1', 'req_1', event1);

    vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
    vi.mocked(listHookRecords).mockResolvedValue([]);
    await resolvePendingClassifierUsageForSession('s1');
    expect(hasPendingClassifierUsage('s1')).toBe(true);

    vi.mocked(resolveSessionCwd).mockResolvedValue('/a');
    vi.mocked(listHookRecords).mockResolvedValue([]);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: true, reason: 'tracked' });
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(false);

    await resolvePendingClassifierUsageForSession('s1');

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledWith([event1], CLAUDE_CODE_OTLP_AGENT_NAME);
    expect(hasPendingClassifierUsage('s1')).toBe(false);

    await resolvePendingClassifierUsageForSession('s1');
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
  });

  it('test 3: gate untracked — entry dropped, no forward', async () => {
    const event1 = { foo: 'bar' };
    holdPendingClassifierUsage('s3', 'req_1', event1);

    vi.mocked(resolveSessionCwd).mockResolvedValue('/a');
    vi.mocked(listHookRecords).mockResolvedValue([]);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: false, reason: 'not-in-allowlist' });

    await resolvePendingClassifierUsageForSession('s3');

    expect(hasPendingClassifierUsage('s3')).toBe(false);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('test 4: session-end event present even though cwd never resolved — entry dropped, no forward', async () => {
    const event1 = { foo: 'bar' };
    holdPendingClassifierUsage('s4', 'req_1', event1);

    vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
    vi.mocked(listHookRecords).mockResolvedValue([{ type: 'agent.session.end', session_id: 's4' }]);

    await resolvePendingClassifierUsageForSession('s4');

    expect(hasPendingClassifierUsage('s4')).toBe(false);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
  });

  it('test 5: age bound exceeded — entry dropped even without session-end or resolved cwd', async () => {
    const event1 = { foo: 'bar' };

    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000_000);
    holdPendingClassifierUsage('s5', 'req_1', event1);

    nowSpy.mockReturnValue(1_000_000 + 11 * 60 * 1000); // > 10 minutes later

    vi.mocked(resolveSessionCwd).mockResolvedValue(undefined);
    vi.mocked(listHookRecords).mockResolvedValue([]);

    await resolvePendingClassifierUsageForSession('s5');

    expect(hasPendingClassifierUsage('s5')).toBe(false);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();

    nowSpy.mockRestore();
  });

  it('test 6: a redelivery already in the spool is dropped, not sent again', async () => {
    const deliver = vi.fn().mockResolvedValue(true);
    const destination = { project: 'p1', environmentUrl: 'https://env.example.com', owner: 'o@x.com' };
    holdUndeliveredClassifierUsage('s6', 'req_1', { foo: 'bar' }, { deliver, destination });
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(true);

    await resolvePendingClassifierUsageForSession('s6');

    expect(isClassifierUsageRecorded).toHaveBeenCalledWith('s6', 'req_1', destination);
    expect(deliver).not.toHaveBeenCalled();
    expect(hasPendingClassifierUsage('s6')).toBe(false);
  });

  it('test 11: a failed redelivery stays queued until it succeeds, without waiting on cwd', async () => {
    const deliver = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    holdUndeliveredClassifierUsage('s11', 'req_1', { foo: 'bar' }, { deliver });

    await resolvePendingClassifierUsageForSession('s11');
    expect(hasPendingClassifierUsage('s11')).toBe(true);

    await resolvePendingClassifierUsageForSession('s11');
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(hasPendingClassifierUsage('s11')).toBe(false);
    expect(resolveSessionCwd).not.toHaveBeenCalled();
  });

  it('test 12: a held record whose first forward fails is kept and redelivered', async () => {
    holdPendingClassifierUsage('s12', 'req_1', { foo: 'bar' });
    vi.mocked(resolveSessionCwd).mockResolvedValue('/a');
    vi.mocked(listHookRecords).mockResolvedValue([]);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: true, reason: 'tracked' });
    vi.mocked(forwardOtlpEventsToSpool).mockResolvedValueOnce(false);

    await resolvePendingClassifierUsageForSession('s12');
    expect(hasPendingClassifierUsage('s12')).toBe(true);

    await resolvePendingClassifierUsageForSession('s12');
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(2);
    expect(hasPendingClassifierUsage('s12')).toBe(false);
  });

  it('test 13: an entry that throws is kept and does not stop the next one', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('boom'));
    const working = vi.fn().mockResolvedValue(true);
    holdUndeliveredClassifierUsage('s13', 'req_1', {}, { deliver: failing });
    holdUndeliveredClassifierUsage('s13', 'req_2', {}, { deliver: working });

    await resolvePendingClassifierUsageForSession('s13');

    expect(working).toHaveBeenCalledTimes(1);
    expect(hasPendingClassifierUsage('s13')).toBe(true);
    expirePendingClassifierUsageAtSessionEnd('s13');
  });

  it('test 7: expirePendingClassifierUsageAtSessionEnd drops all entries for a session, synchronously, no I/O', () => {
    holdPendingClassifierUsage('s7', 'req_1', { foo: 'bar' });
    holdPendingClassifierUsage('s7', 'req_2', { foo: 'baz' });

    expirePendingClassifierUsageAtSessionEnd('s7');

    expect(hasPendingClassifierUsage('s7')).toBe(false);
    expect(forwardOtlpEventsToSpool).not.toHaveBeenCalled();
    expect(resolveSessionHookFields).not.toHaveBeenCalled();
    expect(resolveSessionCwd).not.toHaveBeenCalled();
    expect(listHookRecords).not.toHaveBeenCalled();
    expect(evaluateClaudeAnalyticsGate).not.toHaveBeenCalled();
  });

  it('test 8: two entries, same session, resolved independently — only the resolvable one forwards and clears', async () => {
    const eventResolvable = { kind: 'resolvable' };
    const eventPending = { kind: 'pending' };
    holdPendingClassifierUsage('s8', 'req_resolvable', eventResolvable);
    holdPendingClassifierUsage('s8', 'req_pending', eventPending);

    // First entry processed sees a resolved cwd; second (processed independently) still sees none.
    vi.mocked(resolveSessionCwd).mockResolvedValueOnce('/a').mockResolvedValueOnce(undefined);
    vi.mocked(listHookRecords).mockResolvedValue([]);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: true, reason: 'tracked' });
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(false);

    await resolvePendingClassifierUsageForSession('s8');

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledWith([eventResolvable], CLAUDE_CODE_OTLP_AGENT_NAME);
    expect(hasPendingClassifierUsage('s8')).toBe(true);
  });

  it('test 9: hasPendingClassifierUsage for a session with nothing held is false, synchronously', () => {
    expect(hasPendingClassifierUsage('s9-never-held')).toBe(false);
  });

  it('test 10: two concurrent resolution attempts for the same session never both forward the same entry', async () => {
    const event1 = { foo: 'bar' };
    holdPendingClassifierUsage('s10', 'req_1', event1);

    vi.mocked(resolveSessionCwd).mockResolvedValue('/a');
    vi.mocked(listHookRecords).mockResolvedValue([]);
    vi.mocked(evaluateClaudeAnalyticsGate).mockResolvedValue({ tracked: true, reason: 'tracked' });
    vi.mocked(isClassifierUsageRecorded).mockResolvedValue(false);

    await Promise.all([
      resolvePendingClassifierUsageForSession('s10'),
      resolvePendingClassifierUsageForSession('s10'),
    ]);

    expect(forwardOtlpEventsToSpool).toHaveBeenCalledTimes(1);
    expect(forwardOtlpEventsToSpool).toHaveBeenCalledWith([event1], CLAUDE_CODE_OTLP_AGENT_NAME);
    expect(hasPendingClassifierUsage('s10')).toBe(false);
  });
});
