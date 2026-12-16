/**
 * How many records an OTLP export request carries: log records, spans, or metric data points, the unit the backend's
 * partial success counts its rejections in. JSON and hand-encoded protobuf payloads.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { countOtlpRecords } from '../otlp-record-count.js';

/** A length-delimited protobuf field (`field`, wire type 2). */
const ld = (field: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([(field << 3) | 2, body.length]), body]);
};
const leaf = Buffer.from([0x08, 0x01]);

describe('countOtlpRecords', () => {
  it('counts the log records of a JSON export request across resources and scopes', () => {
    const body = JSON.stringify({
      resourceLogs: [
        { scopeLogs: [{ logRecords: [{}, {}] }, { logRecords: [{}] }] },
        { scopeLogs: [{ logRecords: [{}] }] },
      ],
    });
    expect(countOtlpRecords(body, 'logs')).toBe(4);
  });

  it('counts the spans of a JSON export request', () => {
    expect(countOtlpRecords(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{}, {}, {}] }] }] }), 'traces')).toBe(3);
  });

  it('counts the data points of a JSON metrics request, whatever the metric kind', () => {
    const body = JSON.stringify({
      resourceMetrics: [{ scopeMetrics: [{ metrics: [
        { sum: { dataPoints: [{}, {}] } },
        { gauge: { dataPoints: [{}] } },
        { histogram: { dataPoints: [{}] } },
      ] }] }],
    });
    expect(countOtlpRecords(body, 'metrics')).toBe(4);
  });

  it('counts the log records and spans of a protobuf export request', () => {
    // Export*ServiceRequest{1: Resource*{2: Scope*{2: record}}}
    const body = ld(1, ld(1, leaf), ld(2, ld(1, leaf), ld(2, leaf), ld(2, leaf)), ld(2, ld(2, leaf)));
    expect(countOtlpRecords(body, 'logs')).toBe(3);
    expect(countOtlpRecords(Buffer.concat([body, body]), 'traces')).toBe(6);
  });

  it('counts the data points of a protobuf metrics request', () => {
    // Metric{1: name, 7: Sum{1: point, 1: point}} and Metric{5: Gauge{1: point}}
    const sum = ld(2, ld(1, Buffer.from('m')), ld(7, ld(1, leaf), ld(1, leaf)));
    const gauge = ld(2, ld(5, ld(1, leaf)));
    expect(countOtlpRecords(ld(1, ld(2, sum, gauge)), 'metrics')).toBe(3);
  });

  it('answers undefined for a payload it cannot read', () => {
    expect(countOtlpRecords('not json', 'logs')).toBeUndefined();
    expect(countOtlpRecords(JSON.stringify({ resourceLogs: 'x' }), 'logs')).toBeUndefined();
    expect(countOtlpRecords(Buffer.from([0x0a, 0x7f, 0x01]), 'logs')).toBeUndefined();
  });
});
