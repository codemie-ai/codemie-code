import { flagState } from '../../core/evidence/routing.js';

const TELEMETRY_SWITCH = 'CLAUDE_CODE_ENABLE_TELEMETRY';
const SIGNALS = ['LOGS', 'METRICS', 'TRACES'];
const ENDPOINTS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
];
const PROTOCOL = 'OTEL_EXPORTER_OTLP_PROTOCOL';
// With no endpoint, Claude Code sends to its default local address only when every signal exported as `otlp` has one of
// these protocols — its own (`OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL`) or the generic one; one such signal without a
// protocol and nothing is sent at all.
const DEFAULT_ADDRESS_PROTOCOLS = ['http/protobuf', 'http/json', 'grpc'];

/** A non-string value counts as absent. */
function text(env: Record<string, unknown>, name: string): string | undefined {
  const value = env[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Whether the values Claude Code will see send its own telemetry to a collector the user set: the export switch on,
 * at least one signal exported as `otlp`, and an address — an endpoint, or protocols under which Claude Code sends to
 * its default local address. Headers are not looked at, and a signal's exporter is not paired with its endpoint.
 */
export function hasOwnCollector(env: Record<string, unknown>): boolean {
  if (flagState(text(env, TELEMETRY_SWITCH)) !== 'on') return false;
  const otlpSignals = SIGNALS.filter((signal) =>
    (text(env, `OTEL_${signal}_EXPORTER`) ?? '').split(',').some((part) => part.trim() === 'otlp')
  );
  if (otlpSignals.length === 0) return false;
  if (ENDPOINTS.some((name) => (text(env, name) ?? '').trim() !== '')) return true;
  const generic = (text(env, PROTOCOL) ?? '').trim();
  return otlpSignals.every((signal) =>
    DEFAULT_ADDRESS_PROTOCOLS.includes((text(env, `OTEL_EXPORTER_OTLP_${signal}_PROTOCOL`) ?? '').trim() || generic)
  );
}
