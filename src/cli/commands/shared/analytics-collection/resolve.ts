/**
 * The resolver of the collection: the only place that decides which `AnalyticsCollection` a process runs.
 */
import { SessionProxyPolicy } from '@/agents/core/collection-policy.js';
import { backendCollection } from './backend.js';
import { destinationFromEnv } from './destination.js';
import type { AnalyticsCollection } from './types.js';

/**
 * The collection of this process: the backend one, answering with the launch's own destination when the launch's env
 * names one (a session proxy's, or a JWT launch's do-not-send one). Reads no credentials and no daemon state.
 */
export async function resolveCollection(): Promise<AnalyticsCollection> {
  const collection = backendCollection();
  const launch = destinationFromEnv(process.env);
  if (launch === null) return collection;
  // A JWT launch's do-not-send destination answers under the backend policy: nothing is collected for it, so there is
  // no session to "always track" and no gate of the always-tracked policy to run.
  if (launch.source === 'none') return { ...collection, destination: async () => launch };
  // The launch's own destination answers, under the policy that always tracks it: no daemon state is read for it.
  return { ...collection, destination: async () => launch, hookPolicy: () => new SessionProxyPolicy() };
}
