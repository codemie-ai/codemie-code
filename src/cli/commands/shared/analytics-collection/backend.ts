/**
 * The collection of a machine with a CodeMie backend: hooks spool through the proxy daemon, which sends to CodeMie.
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { ensureOtlpProxy } from '../../proxy/otlp-cold-start.js';
import { backgroundDestination } from './destination.js';
import type { AnalyticsCollection } from './types.js';

/** The backend collection: hooks under `BackendPolicy`, and the OTLP proxy as the launcher. */
export function backendCollection(): AnalyticsCollection {
  return {
    kind: 'backend',
    hookPolicy: () => new BackendPolicy(),
    destination: backgroundDestination,
    launcher: ensureOtlpProxy,
  };
}
