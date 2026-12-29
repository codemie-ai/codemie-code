import { describe, it, expect } from 'vitest';
import { renderHint } from '@/utils/hint.js';
import { verdict } from '../doctor/delivery-sections.js';
import { DOCTOR_COMMAND } from '../doctor/sections.js';
import { DELIVERY_REASONS, unknownHint, type DeliveryHealth, type DeliveryReason } from '../delivery-health.js';

const CHECK_AGAIN = renderHint({ reason: 'it clears once CodeMie accepts the data; check again later', command: DOCTOR_COMMAND });

describe('verdict', () => {
  it('healthy: an ok row, no hint', () => {
    expect(verdict({ status: 'healthy' })).toEqual({ id: 'delivery', status: 'ok', message: 'Analytics delivery: healthy' });
  });

  it.each<DeliveryHealth>([{ status: 'unknown' }, { status: 'unknown', incomplete: true }])('unknown %j: drawn info, with why', (health) => {
    expect(verdict(health)).toEqual({ id: 'delivery', status: 'info', message: `Analytics delivery: unknown (${unknownHint(health)})` });
  });

  it.each(Object.keys(DELIVERY_REASONS) as DeliveryReason[])('unhealthy %s: its label, its level and its fix hint', (reason) => {
    const entry = DELIVERY_REASONS[reason];
    expect(verdict({ status: 'unhealthy', reason })).toEqual({
      id: 'delivery',
      status: entry.command ? 'error' : 'warn',
      message: `Analytics delivery: unhealthy (${entry.label})`,
      hint: entry.command ? renderHint({ reason: entry.label, command: entry.command }) : CHECK_AGAIN,
    });
  });

  it('unhealthy without a reason: warn, no label, the check-again hint', () => {
    expect(verdict({ status: 'unhealthy' })).toEqual({
      id: 'delivery', status: 'warn', message: 'Analytics delivery: unhealthy', hint: CHECK_AGAIN,
    });
  });
});
