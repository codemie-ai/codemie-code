import { describe, it, expect } from 'vitest';
import { gradeDelivery, gradeLiveness, type LivenessContact } from '../doctor/graders.js';
import { DELIVERY_REASONS, type DeliveryReason } from '../delivery-health.js';
import { FIX_TABLE, fixFor } from '../../analytics/health/contract.js';
import { WORK_CONSENT_FIX } from '../session-state.js';

const PID = 4242;
const contact = (over: Partial<LivenessContact> = {}): LivenessContact => ({
  reply: { status: 200, body: { status: 'ok', pid: PID } },
  expectedPid: PID,
  watcherUnhealthy: false,
  outdated: false,
  ...over,
});

describe('gradeLiveness', () => {
  it('ok when the daemon answers with its own pid', () => {
    expect(gradeLiveness(contact())).toEqual({ level: 'ok', reason: 'ok' });
  });

  it('no answer: error/down with the restart fix', () => {
    expect(gradeLiveness(contact({ reply: undefined }))).toEqual({ level: 'error', reason: 'down', fix: FIX_TABLE.down });
  });

  it('401: error/unauthorized with the sign-in fix', () => {
    expect(gradeLiveness(contact({ reply: { status: 401 } }))).toEqual({ level: 'error', reason: 'unauthorized', fix: FIX_TABLE.unauthorized });
  });

  it('any other non-2xx: error/down', () => {
    expect(gradeLiveness(contact({ reply: { status: 503 } }))).toMatchObject({ level: 'error', reason: 'down' });
  });

  it('a foreign pid answering on the port: error/foreign_process, never ok', () => {
    expect(gradeLiveness(contact({ reply: { status: 200, body: { status: 'ok', pid: PID + 1 } } })))
      .toEqual({ level: 'error', reason: 'foreign_process', fix: FIX_TABLE.foreign_process });
  });

  it('a reply without a pid: error/foreign_process', () => {
    expect(gradeLiveness(contact({ reply: { status: 200, body: { status: 'ok' } } }))).toMatchObject({ level: 'error', reason: 'foreign_process' });
    expect(gradeLiveness(contact({ reply: { status: 200, body: undefined } }))).toMatchObject({ level: 'error', reason: 'foreign_process' });
  });

  it('a foreign pid beats outdated and watcher flags', () => {
    expect(gradeLiveness(contact({ reply: { status: 200, body: { pid: 1 } }, outdated: true, watcherUnhealthy: true })).level).toBe('error');
  });

  it('a daemon started by an older CLI: warn/outdated', () => {
    expect(gradeLiveness(contact({ outdated: true }))).toEqual({ level: 'warn', reason: 'outdated', fix: FIX_TABLE.outdated });
  });

  it('a daemon whose watcher recorded a problem: warn/watcher_unhealthy', () => {
    expect(gradeLiveness(contact({ watcherUnhealthy: true }))).toEqual({ level: 'warn', reason: 'watcher_unhealthy', fix: FIX_TABLE.watcher_unhealthy });
  });
});

describe('gradeDelivery', () => {
  it('healthy: ok', () => {
    expect(gradeDelivery({ status: 'healthy' })).toEqual({ level: 'ok', reason: 'ok' });
  });

  it.each(Object.keys(DELIVERY_REASONS) as DeliveryReason[])('unhealthy %s: error when the reason has a command, else warn', (reason) => {
    const grade = gradeDelivery({ status: 'unhealthy', reason });
    expect(grade.reason).toBe(reason);
    expect(grade.level).toBe(DELIVERY_REASONS[reason].command ? 'error' : 'warn');
    expect(grade.fix).toEqual(fixFor(reason));
  });

  it('the six reasons grade as before: three errors, three warnings', () => {
    const levels = (Object.keys(DELIVERY_REASONS) as DeliveryReason[]).map((reason) => [reason, gradeDelivery({ status: 'unhealthy', reason }).level]);
    expect(Object.fromEntries(levels)).toEqual({
      credentials_expired: 'error',
      auth_rejected: 'error',
      identity_mismatch: 'error',
      send_failed: 'warn',
      classification_unreachable: 'warn',
      classification_unsupported: 'warn',
    });
  });

  it('unhealthy without a reason: warn/other', () => {
    expect(gradeDelivery({ status: 'unhealthy' })).toEqual({ level: 'warn', reason: 'other' });
  });

  it('unknown: unknown, unchecked when not reported, other when the spool could not be read', () => {
    expect(gradeDelivery({ status: 'unknown' })).toEqual({ level: 'unknown', reason: 'unchecked' });
    expect(gradeDelivery({ status: 'unknown', incomplete: true })).toEqual({ level: 'unknown', reason: 'other' });
  });
});

describe('WORK_CONSENT_FIX', () => {
  it('is the fix of work_consent_required, with the literal consent command', () => {
    expect(fixFor('work_consent_required')).toEqual(WORK_CONSENT_FIX);
    expect(WORK_CONSENT_FIX.command).toBe('codemie proxy analytics consent grant');
  });
});
