/**
 * Spool delivery summary: pending bytes, the endpoint-mismatch hold and live delivery-failure records,
 * read from real spool files and status files in a temp CODEMIE_HOME.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeSpoolDelivery } from '../delivery-summary.js';
import { recordDrop } from '../drop-ledger.js';
import { createStatus, type SessionStatus } from '../session-status.js';
import { spoolRoot, statusFile, streamFile, type SpoolStream } from '../spool-paths.js';

describe('summarizeSpoolDelivery', () => {
  let home: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.CODEMIE_HOME;
    home = await mkdtemp(join(tmpdir(), 'otlp-delivery-summary-'));
    process.env.CODEMIE_HOME = home;
    await mkdir(spoolRoot(), { recursive: true });
  });
  afterEach(async () => {
    if (prev === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  async function session(
    id: string,
    sizes: Partial<Record<SpoolStream, number>>,
    patch: (status: SessionStatus) => void = () => undefined
  ): Promise<void> {
    for (const [stream, size] of Object.entries(sizes)) {
      await writeFile(streamFile(id, stream as SpoolStream), 'x'.repeat(size));
    }
    const status = createStatus();
    patch(status);
    await writeFile(statusFile(id), JSON.stringify(status));
  }

  const failure = (cursor: number, end: number, nextAt: number, detail?: string): NonNullable<SessionStatus['delivery']>['hooks'] => ({
    reason: 'delivery_failed', since: 1000, cursor, end, attempts: 1, nextAt, ...(detail ? { detail } : {}),
  });

  it('reports nothing for an empty or missing spool', async () => {
    await rm(spoolRoot(), { recursive: true, force: true });
    expect(await summarizeSpoolDelivery()).toEqual({ pendingBytes: 0, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false });
  });

  it('marks the summary incomplete when the spool root exists but cannot be listed', async () => {
    await rm(spoolRoot(), { recursive: true, force: true });
    await writeFile(spoolRoot(), 'not a directory');
    expect(await summarizeSpoolDelivery()).toEqual({ pendingBytes: 0, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false, incomplete: true });
  });

  it('sums unsent bytes across streams and sessions', async () => {
    await session('a', { hooks: 100, logs: 50 }, (s) => { s.cursors.hooks = 40; });
    await session('b', { metricsJson: 30 });
    expect(await summarizeSpoolDelivery()).toEqual({ pendingBytes: 60 + 50 + 30, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false });
  });

  it('flags a mismatch hold only while the session has pending data', async () => {
    const hold = (s: SessionStatus): void => { s.holds = { session: { reason: 'analytics_endpoint_mismatch', since: 1 } }; };
    await session('held', { hooks: 10 }, hold);
    expect((await summarizeSpoolDelivery()).mismatchHeld).toBe(true);
    await rm(streamFile('held', 'hooks'));
    await session('held', { hooks: 10 }, (s) => { hold(s); s.cursors.hooks = 10; });
    expect((await summarizeSpoolDelivery()).mismatchHeld).toBe(false);
  });

  it('keeps a fresh stamp_pending hold out of the held amounts and the stale flag', async () => {
    await session('other', { hooks: 10 }, (s) => { s.holds = { session: { reason: 'stamp_pending', since: Date.now() } }; });
    expect(await summarizeSpoolDelivery()).toEqual({ pendingBytes: 10, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false });
  });

  it('reports a live delivery-failure record with its retry time and detail', async () => {
    await session('failing', { hooks: 100 }, (s) => { s.delivery = { hooks: failure(0, 100, 2000, 'http_503') }; });
    expect((await summarizeSpoolDelivery()).sendFailure).toEqual({ nextAt: 2000, detail: 'http_503' });
  });

  it('reports the earliest retry across streams and sessions that are not held, with the detail of that same record', async () => {
    const now = Date.now();
    await session('late', { hooks: 100, logs: 100 }, (s) => {
      s.delivery = { hooks: failure(0, 100, now + 9000, 'http_500'), logs: failure(0, 100, now + 5000, 'http_502') };
    });
    await session('early', { hooks: 100 }, (s) => { s.delivery = { hooks: failure(0, 100, now + 3000, 'request_error') }; });
    await session('unreachable-late', { hooks: 100 }, (s) => { s.delivery = { hooks: failure(0, 100, now + 7000) }; });
    // A held session is never retried, so its record (a retry time long past) must not set the retry time.
    await session('held-earlier', { hooks: 100 }, (s) => {
      s.holds = { session: { reason: 'publication_stopped', since: 1 } };
      s.delivery = { hooks: failure(0, 100, now - 16 * 3_600_000, 'request_error') };
    });
    expect((await summarizeSpoolDelivery()).sendFailure).toEqual({ nextAt: now + 3000, detail: 'request_error' });
  });

  it('reports no failure for a session held as a whole, but still counts its unsent bytes', async () => {
    await session('stopped', { hooks: 100, logs: 20 }, (s) => {
      s.holds = { session: { reason: 'publication_stopped', since: 1 } };
      s.delivery = { hooks: failure(0, 100, 1000, 'request_error') };
    });
    expect(await summarizeSpoolDelivery()).toEqual({ pendingBytes: 120, heldBytes: 120, heldByReason: { publication_stopped: 120 }, heldSinceByReason: { publication_stopped: 1 }, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false });
  });

  it('counts the bytes of sessions held as a whole, across sessions, as held', async () => {
    await session('stopped', { hooks: 100, logs: 20 }, (s) => { s.holds = { session: { reason: 'publication_stopped', since: 1 } }; });
    await session('consent', { hooks: 30 }, (s) => { s.holds = { session: { reason: 'work_consent_required', since: 1 } }; });
    await session('healthy', { hooks: 500 });
    const summary = await summarizeSpoolDelivery();
    expect(summary.pendingBytes).toBe(650);
    expect(summary.heldBytes).toBe(150);
  });

  it('sums the held bytes per reason across sessions; heldBytes keeps its meaning (the total)', async () => {
    await session('consent-a', { hooks: 30 }, (s) => { s.holds = { session: { reason: 'work_consent_required', since: 1 } }; });
    await session('consent-b', { hooks: 20, logs: 5 }, (s) => { s.holds = { session: { reason: 'work_consent_required', since: 1 } }; });
    await session('stopped', { hooks: 100 }, (s) => { s.holds = { session: { reason: 'publication_stopped', since: 1 } }; });
    await session('healthy', { hooks: 500 });
    const summary = await summarizeSpoolDelivery();
    expect(summary.heldByReason).toEqual({ work_consent_required: 55, publication_stopped: 100 });
    expect(summary.heldBytes).toBe(155);
  });

  it('does not count a classification stall, or the short wait of a new session, as held', async () => {
    for (const reason of ['publication_contract_unavailable', 'organization_encoding_unsupported', 'stamp_pending'] as const) {
      await session(reason, { hooks: 10 }, (s) => { s.holds = { session: { reason, since: Date.now() - 60_000 } }; });
    }
    const summary = await summarizeSpoolDelivery();
    expect(summary.pendingBytes).toBe(30);
    expect(summary.stampPendingStale).toBe(false);
    expect(summary).not.toHaveProperty('heldBytes');
    expect(summary).not.toHaveProperty('heldByReason');
  });

  it('flags a stamp_pending hold of 15 minutes or more and counts it as held, with its since and session', async () => {
    const since = Date.now() - 16 * 60_000;
    await session('stale', { hooks: 10 }, (s) => { s.holds = { session: { reason: 'stamp_pending', since } }; });
    const summary = await summarizeSpoolDelivery();
    expect(summary.stampPendingStale).toBe(true);
    expect(summary.heldByReason).toEqual({ stamp_pending: 10 });
    expect(summary.heldSinceByReason).toEqual({ stamp_pending: since });
    expect(summary.heldSessions).toEqual([{ sessionId: 'stale', reason: 'stamp_pending', bytes: 10 }]);
  });

  it('does not flag a stamp_pending hold under 15 minutes, nor one without pending bytes or a finite since', async () => {
    await session('fresh', { hooks: 10 }, (s) => { s.holds = { session: { reason: 'stamp_pending', since: Date.now() - 60_000 } }; });
    await session('drained', { hooks: 10 }, (s) => { s.cursors.hooks = 10; s.holds = { session: { reason: 'stamp_pending', since: 1 } }; });
    await session('nosince', { hooks: 10 }, (s) => { s.holds = { session: { reason: 'stamp_pending' } } as unknown as SessionStatus['holds']; });
    expect((await summarizeSpoolDelivery()).stampPendingStale).toBe(false);
  });

  it('counts endpoint-mismatch sessions as held with the earliest since', async () => {
    await session('m1', { hooks: 10 }, (s) => { s.holds = { session: { reason: 'analytics_endpoint_mismatch', since: 500 } }; });
    await session('m2', { hooks: 20 }, (s) => { s.holds = { session: { reason: 'analytics_endpoint_mismatch', since: 300 } }; });
    const summary = await summarizeSpoolDelivery();
    expect(summary.heldByReason).toEqual({ analytics_endpoint_mismatch: 30 });
    expect(summary.heldSinceByReason).toEqual({ analytics_endpoint_mismatch: 300 });
    expect(summary.heldSessions).toHaveLength(2);
  });

  it('does not count a session held on a single stream, nor a held session with nothing pending', async () => {
    await session('stream-held', { hooks: 100, logs: 20 }, (s) => { s.holds = { logs: { reason: 'otlp_unparseable', since: 1 } }; });
    await session('drained', { hooks: 10 }, (s) => { s.cursors.hooks = 10; s.holds = { session: { reason: 'publication_stopped', since: 1 } }; });
    const summary = await summarizeSpoolDelivery();
    expect(summary).not.toHaveProperty('heldBytes');
    expect(summary).not.toHaveProperty('heldByReason');
  });

  it('keeps the failure of a stream that is held on its own, because that stream is still retried', async () => {
    await session('stream-held', { hooks: 100, logs: 20 }, (s) => {
      s.holds = { logs: { reason: 'otlp_unparseable', since: 1 } };
      s.delivery = { hooks: failure(0, 100, 1000, 'http_503') };
    });
    expect((await summarizeSpoolDelivery()).sendFailure).toEqual({ nextAt: 1000, detail: 'http_503' });
  });

  it('omits the detail when the earliest failure record has none', async () => {
    await session('no-detail', { hooks: 100 }, (s) => { s.delivery = { hooks: failure(0, 100, 1500) }; });
    expect((await summarizeSpoolDelivery()).sendFailure).toEqual({ nextAt: 1500 });
  });

  it('ignores a failure record whose cursor has moved', async () => {
    await session('moved', { hooks: 100 }, (s) => { s.cursors.hooks = 50; s.delivery = { hooks: failure(0, 100, 2000) }; });
    expect((await summarizeSpoolDelivery()).sendFailure).toBeUndefined();
  });

  it('ignores a failure record whose file is shorter than its end', async () => {
    await session('short', { hooks: 60 }, (s) => { s.delivery = { hooks: failure(0, 100, 2000) }; });
    expect((await summarizeSpoolDelivery()).sendFailure).toBeUndefined();
  });

  it('counts the stream files of a corrupt status as pending and sets no flags', async () => {
    await writeFile(streamFile('corrupt', 'hooks'), 'x'.repeat(25));
    await writeFile(streamFile('corrupt', 'logs'), 'x'.repeat(5));
    await writeFile(statusFile('corrupt'), '{not json');
    expect(await summarizeSpoolDelivery()).toEqual({
      pendingBytes: 30,
      mismatchHeld: false,
      stampPendingStale: false,
      classificationStalled: false,
      organizationEncodingStalled: false,
    });
  });

  it('flags classificationStalled when held on a qualifying reason with pending data', async () => {
    await session('stalled', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'publication_contract_unavailable', since: 1 } };
    });
    expect((await summarizeSpoolDelivery()).classificationStalled).toBe(true);
  });

  it('flags classificationStalled for organization_encoding_unsupported too', async () => {
    await session('stalled-encoding', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'organization_encoding_unsupported', since: 1 } };
    });
    expect((await summarizeSpoolDelivery()).classificationStalled).toBe(true);
  });

  it('flags organizationEncodingStalled only for organization_encoding_unsupported with pending data', async () => {
    await session('stalled-encoding', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'organization_encoding_unsupported', since: 1 } };
    });
    expect((await summarizeSpoolDelivery()).organizationEncodingStalled).toBe(true);
  });

  it('does not flag organizationEncodingStalled for publication_contract_unavailable', async () => {
    await session('stalled-contract', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'publication_contract_unavailable', since: 1 } };
    });
    const summary = await summarizeSpoolDelivery();
    expect(summary.classificationStalled).toBe(true);
    expect(summary.organizationEncodingStalled).toBe(false);
  });

  it('does not flag organizationEncodingStalled on organization_encoding_unsupported without pending bytes', async () => {
    await session('stalled-encoding-sent', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'organization_encoding_unsupported', since: 1 } };
      s.cursors.hooks = 10;
    });
    expect((await summarizeSpoolDelivery()).organizationEncodingStalled).toBe(false);
  });

  it('never flags classificationStalled for publication_stopped', async () => {
    await session('stopped', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'publication_stopped', since: 1 } };
    });
    expect((await summarizeSpoolDelivery()).classificationStalled).toBe(false);
  });

  it('does not flag classificationStalled on a qualifying reason without pending bytes', async () => {
    await session('stalled-sent', { hooks: 10 }, (s) => {
      s.holds = { session: { reason: 'publication_contract_unavailable', since: 1 } };
      s.cursors.hooks = 10;
    });
    expect((await summarizeSpoolDelivery()).classificationStalled).toBe(false);
  });

  it.each(['no_project', 'project_conflict_discard'] as const)(
    'reports the newest drop across sessions: a local %s loss after a backend discard',
    async (reason) => {
      await session('discarded', {}, (s) => {
        s.lastDiscard = { reason: 'cli_analytics_disabled', stream: 'hooks', bytes: 10, at: 1_000 };
      });
      await session('local-loss', {}, (s) => {
        s.lastLoss = { reason, at: 2_000, bytes: 200, stream: 'hooks' };
      });
      expect((await summarizeSpoolDelivery()).latestDrop).toEqual({ reason, stream: 'hooks', at: 2_000, local: true });
    }
  );

  it('reports a retention-bound loss newer than every discard, without a stream', async () => {
    await session('mixed', {}, (s) => {
      s.lastDiscard = { reason: 'project_context_required', stream: 'hooks', bytes: 10, at: 1_000 };
      s.lastLoss = { reason: 'delivery_failed', at: 3_000, bytes: 50 };
    });
    expect((await summarizeSpoolDelivery()).latestDrop).toEqual({ reason: 'delivery_failed', at: 3_000, local: true });
  });

  describe('the last drop time kept after the session status is deleted', () => {
    it('reports it with the generic retention reason when no session records a drop', async () => {
      const at = Date.now() - 1_000;
      await recordDrop(at);
      expect(await summarizeSpoolDelivery()).toMatchObject({ latestDrop: { reason: 'retention_limit', at, local: true } });
    });

    it('yields to a newer drop from a session status, which names its own reason', async () => {
      const at = Date.now() - 2_000;
      await recordDrop(at);
      await session('newer', {}, (s) => {
        s.lastLoss = { reason: 'delivery_failed', at: at + 1_000, bytes: 5, stream: 'hooks' };
      });
      expect((await summarizeSpoolDelivery()).latestDrop).toEqual({ reason: 'delivery_failed', stream: 'hooks', at: at + 1_000, local: true });
    });

    it('never changes the delivery flags', async () => {
      await recordDrop(Date.now());
      expect(await summarizeSpoolDelivery()).toMatchObject({ mismatchHeld: false, stampPendingStale: false, classificationStalled: false });
    });
  });
});
