/**
 * @group unit
 */
import { describe, it, expect } from 'vitest';
import { hasOwnCollector } from '../own-collector.js';

const collector = (): Record<string, unknown> => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c.example:4318',
});

const without = (env: Record<string, unknown>, ...names: string[]): Record<string, unknown> => {
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
};

const EXPORTERS = ['OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER', 'OTEL_TRACES_EXPORTER'];
const ENDPOINTS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
];

describe('hasOwnCollector', () => {
  it.each(['1', 'true', 'TRUE', 'True', 'yes', 'on', ' 1 '])('the switch %j is on', (value) => {
    expect(hasOwnCollector({ ...collector(), CLAUDE_CODE_ENABLE_TELEMETRY: value })).toBe(true);
  });

  it.each(['0', 'false', 'no', 'off', '2', 'enabled', ''])('the switch %j is not on', (value) => {
    expect(hasOwnCollector({ ...collector(), CLAUDE_CODE_ENABLE_TELEMETRY: value })).toBe(false);
  });

  it('no switch at all is not on', () => {
    expect(hasOwnCollector(without(collector(), 'CLAUDE_CODE_ENABLE_TELEMETRY'))).toBe(false);
  });

  it.each(EXPORTERS)('%s alone as otlp exports', (name) => {
    expect(hasOwnCollector({ ...without(collector(), 'OTEL_LOGS_EXPORTER'), [name]: 'otlp' })).toBe(true);
  });

  it.each(['otlp,console', 'console, otlp'])('an exporter list %j holding otlp exports', (value) => {
    expect(hasOwnCollector({ ...collector(), OTEL_LOGS_EXPORTER: value })).toBe(true);
  });

  it('no exporter name at all exports nothing', () => {
    expect(hasOwnCollector(without(collector(), 'OTEL_LOGS_EXPORTER'))).toBe(false);
  });

  it.each(['none', 'console'])('all three exporters %j export nothing', (value) => {
    const env = { ...collector(), ...Object.fromEntries(EXPORTERS.map((name) => [name, value])) };
    expect(hasOwnCollector(env)).toBe(false);
  });

  it.each(ENDPOINTS)('%s alone is an address', (name) => {
    expect(
      hasOwnCollector({ ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'), [name]: 'http://c.example:4318' })
    ).toBe(true);
  });

  it.each(['http/protobuf', 'http/json', 'grpc'])('no endpoint with the protocol %j sends to the default address', (value) => {
    expect(
      hasOwnCollector({ ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'), OTEL_EXPORTER_OTLP_PROTOCOL: value })
    ).toBe(true);
  });

  it.each(['http/protobuf', 'http/json', 'grpc'])(
    'no endpoint with the exported signal\'s own protocol %j sends to the default address',
    (value) => {
      expect(
        hasOwnCollector({ ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'), OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: value })
      ).toBe(true);
    }
  );

  it('no endpoint with a protocol for every exported signal, each its own, sends to the default address', () => {
    expect(
      hasOwnCollector({
        ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'),
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_TRACES_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
      })
    ).toBe(true);
  });

  it('no endpoint and one exported signal without a protocol is no address', () => {
    expect(
      hasOwnCollector({
        ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'),
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
      })
    ).toBe(false);
  });

  it('no endpoint: the generic protocol serves the exported signals that have none of their own', () => {
    expect(
      hasOwnCollector({
        ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'),
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      })
    ).toBe(true);
  });

  it('no endpoint and a protocol only for a signal that is not exported is no address', () => {
    expect(
      hasOwnCollector({
        ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'),
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
      })
    ).toBe(false);
  });

  it('no endpoint and an unknown protocol of the exported signal is no address, whatever the generic one', () => {
    expect(
      hasOwnCollector({
        ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'),
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'foo',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      })
    ).toBe(false);
  });

  it('no endpoint and no protocol is no address', () => {
    expect(hasOwnCollector(without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'))).toBe(false);
  });

  it('no endpoint and an unknown protocol is no address', () => {
    expect(
      hasOwnCollector({ ...without(collector(), 'OTEL_EXPORTER_OTLP_ENDPOINT'), OTEL_EXPORTER_OTLP_PROTOCOL: 'foo' })
    ).toBe(false);
  });

  it('an endpoint of spaces only and no protocol is no address', () => {
    expect(hasOwnCollector({ ...collector(), OTEL_EXPORTER_OTLP_ENDPOINT: '   ' })).toBe(false);
  });

  it.each([
    ['the switch as a number', { CLAUDE_CODE_ENABLE_TELEMETRY: 1 }],
    ['the exporter as a number', { OTEL_LOGS_EXPORTER: 1 }],
    ['the endpoint as a number', { OTEL_EXPORTER_OTLP_ENDPOINT: 4318 }],
    ['the endpoint as null', { OTEL_EXPORTER_OTLP_ENDPOINT: null }],
  ])('%s counts as absent', (_label, change) => {
    expect(hasOwnCollector({ ...collector(), ...change })).toBe(false);
  });

  it('an empty record is no collector', () => {
    expect(hasOwnCollector({})).toBe(false);
  });
});
