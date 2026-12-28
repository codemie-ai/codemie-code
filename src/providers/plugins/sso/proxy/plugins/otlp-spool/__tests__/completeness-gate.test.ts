import { describe, it, expect, afterEach } from 'vitest';
import { gateDecision } from '../completeness-gate.js';
import { hooksOnlyWaitTicks } from '../spool-config.js';
import { createStatus } from '../session-status.js';
import type { SpoolState, StreamState } from '../spool-state.js';

const stream = (size: number): StreamState => ({ exists: size > 0, size, cursor: 0, mtimeMs: size > 0 ? 1 : null });

function spool(data: { hooks?: number; logs?: number; logsJson?: number }): SpoolState {
  return {
    sessionId: 's1',
    streams: {
      hooks: stream(data.hooks ?? 0),
      logs: stream(data.logs ?? 0),
      metrics: stream(0),
      traces: stream(0),
      logsJson: stream(data.logsJson ?? 0),
      metricsJson: stream(0),
      tracesJson: stream(0),
    },
    latestWriteMs: null,
    heldBytes: 0,
  };
}

const statusWith = (waitTicks: number) => ({ ...createStatus(), waitTicks });

describe('gateDecision', () => {
  const original = process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD;
    }
    else process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = original;
  });

  it('sends when hooks and OTEL are both present', () => {
    expect(gateDecision(spool({ hooks: 1, logs: 1 }), statusWith(0), true)).toBe('send');
  });

  it('sends when hooks and a masked-JSON OTEL stream are both present, with no binary OTEL data', () => {
    expect(gateDecision(spool({ hooks: 1, logsJson: 1 }), statusWith(0), true)).toBe('send');
  });

  it('is a noop when neither group is present', () => {
    expect(gateDecision(spool({}), statusWith(0), true)).toBe('noop');
  });

  it('waits for OTEL-only sessions below the limit and skips at the limit', () => {
    const limit = hooksOnlyWaitTicks();
    expect(gateDecision(spool({ logs: 1 }), statusWith(limit - 1), true)).toBe('wait');
    expect(gateDecision(spool({ logs: 1 }), statusWith(limit), true)).toBe('skip');
  });

  it('never sends OTEL-only data, for any waitTicks and hooks-only setting', () => {
    for (const setting of ['true', 'false']) {
      process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = setting;
      for (let ticks = 0; ticks < 50; ticks++) {
        expect(['wait', 'skip']).toContain(gateDecision(spool({ logs: 1 }), statusWith(ticks), true));
      }
    }
  });

  it('keeps the hooks-only behavior', () => {
    const limit = hooksOnlyWaitTicks();
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    expect(gateDecision(spool({ hooks: 1 }), statusWith(limit - 1), true)).toBe('wait');
    expect(gateDecision(spool({ hooks: 1 }), statusWith(limit), true)).toBe('hooks-only-force');
  });

  it('forwards hooks-only at once when OTEL is not expected', () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), false)).toBe('hooks-only-force');
  });

  it('waits for hooks-only when OTEL is not expected but the forward flag is off', () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'false';
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), false)).toBe('wait');
  });

  it('never sends OTEL-only data whatever otelExpected is', () => {
    const limit = hooksOnlyWaitTicks();
    for (const expected of [true, false]) {
      expect(gateDecision(spool({ logs: 1 }), statusWith(0), expected)).toBe('wait');
      expect(gateDecision(spool({ logs: 1 }), statusWith(limit), expected)).toBe('skip');
    }
  });

  it('on stop an ended hooks-only session is sent without the three-tick wait', () => {
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'true';
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), true, { final: true, ended: true })).toBe('hooks-only-force');
    // Only the final flush, only an ended session: a normal tick and a still-open session keep the wait.
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), true, { final: false, ended: true })).toBe('wait');
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), true, { final: true, ended: false })).toBe('wait');
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), true)).toBe('wait');
    // The hooks-only switch and the OTEL-only invariant still hold on stop.
    expect(gateDecision(spool({ logs: 1 }), statusWith(0), true, { final: true, ended: true })).toBe('wait');
    process.env.OTLP_ALLOW_HOOKS_ONLY_FORWARD = 'false';
    expect(gateDecision(spool({ hooks: 1 }), statusWith(0), true, { final: true, ended: true })).toBe('wait');
  });
});
