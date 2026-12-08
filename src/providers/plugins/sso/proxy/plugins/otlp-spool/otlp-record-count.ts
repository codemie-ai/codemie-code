/**
 * How many records an OTLP export request carries, in the unit the backend's partial success counts its rejections
 * in: log records, spans, or metric data points. The forwarder compares the two to tell a partly accepted batch from a
 * fully rejected one. Read-only and tolerant: a payload it cannot read has no count.
 */
import type { OtelStream } from './spool-paths.js';

/** Export*ServiceRequest: `resource_*` = 1, in it `scope_*` = 2, in it the records (or the metrics) = 2. */
const RESOURCE_FIELD = 1;
const SCOPE_FIELD = 2;
const RECORD_FIELD = 2;
/** Metric: gauge = 5, sum = 7, histogram = 9, exponential_histogram = 10, summary = 11; each holds `data_points` = 1. */
const METRIC_DATA_FIELDS: readonly number[] = [5, 7, 9, 10, 11];
const DATA_POINT_FIELD = 1;

const JSON_KEYS: Record<OtelStream, readonly [string, string, string]> = {
  logs: ['resourceLogs', 'scopeLogs', 'logRecords'],
  traces: ['resourceSpans', 'scopeSpans', 'spans'],
  metrics: ['resourceMetrics', 'scopeMetrics', 'metrics'],
};
const JSON_METRIC_KINDS: readonly string[] = ['gauge', 'sum', 'histogram', 'exponentialHistogram', 'summary'];

class Unreadable extends RangeError {}

/** Every length-delimited value of `field` in a protobuf message, in order; other fields are skipped by wire type. */
function repeated(buf: Buffer, field: number): Buffer[] {
  const found: Buffer[] = [];
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      if (pos >= buf.length) throw new Unreadable('truncated');
      const byte = buf[pos++];
      result += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return result;
    }
    throw new Unreadable('varint');
  };
  const skip = (bytes: number): void => {
    if (pos + bytes > buf.length) throw new Unreadable('truncated');
    pos += bytes;
  };
  while (pos < buf.length) {
    const tag = varint();
    const wireType = tag % 8;
    if (wireType === 0) {
      varint();
    } else if (wireType === 1) {
      skip(8);
    } else if (wireType === 5) {
      skip(4);
    } else if (wireType === 2) {
      const length = varint();
      const start = pos;
      skip(length);
      if (Math.floor(tag / 8) === field) found.push(buf.subarray(start, pos));
    } else {
      throw new Unreadable('wire type');
    }
  }
  return found;
}

function countProtobuf(body: Buffer, signal: OtelStream): number {
  const leaves = repeated(body, RESOURCE_FIELD)
    .flatMap((resource) => repeated(resource, SCOPE_FIELD))
    .flatMap((scope) => repeated(scope, RECORD_FIELD));
  if (signal !== 'metrics') return leaves.length;
  return leaves
    .flatMap((metric) => METRIC_DATA_FIELDS.flatMap((kind) => repeated(metric, kind)))
    .reduce((sum, data) => sum + repeated(data, DATA_POINT_FIELD).length, 0);
}

function arrayOf(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Unreadable('not an array');
  return value;
}

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

function countJson(body: string, signal: OtelStream): number {
  const [resources, scopes, records] = JSON_KEYS[signal];
  const leaves = arrayOf(fieldOf(JSON.parse(body), resources))
    .flatMap((resource) => arrayOf(fieldOf(resource, scopes)))
    .flatMap((scope) => arrayOf(fieldOf(scope, records)));
  if (signal !== 'metrics') return leaves.length;
  return leaves.reduce<number>(
    (sum, metric) => sum + JSON_METRIC_KINDS.reduce((n, kind) => n + arrayOf(fieldOf(fieldOf(metric, kind), 'dataPoints')).length, 0),
    0
  );
}

/**
 * The records of one export request of `signal`: a protobuf `Export*ServiceRequest` (a `Buffer`, also several
 * concatenated) or its JSON form (a string). `undefined` when the payload cannot be read.
 */
export function countOtlpRecords(body: Buffer | string, signal: OtelStream): number | undefined {
  try {
    return typeof body === 'string' ? countJson(body, signal) : countProtobuf(body, signal);
  } catch {
    return undefined;
  }
}
