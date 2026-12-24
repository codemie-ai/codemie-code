/**
 * The resolver of the collection: the only place that decides which `AnalyticsCollection` a process runs.
 */
import { BackendPolicy, SessionProxyPolicy } from '@/agents/core/collection-policy.js';
import { destinationFromEnv } from './destination.js';
import { readBackgroundChoice } from './stored-destination.js';
import type { AnalyticsCollection } from './types.js';

/**
 * The machine's collection, the one a command acts on: the local one when the stored background record is the local
 * folder, the ingest one when it is an ingest URL, else the backend one — an unreadable record included. Reads no environment.
 */
export async function backgroundCollection(): Promise<AnalyticsCollection> {
  const { kind } = await readBackgroundChoice();
  // One module per kind, loaded for the kind the machine runs: each pulls in the daemon, connect and agent modules of its own,
  // and a hook (which resolves the collection on every tool call) needs only one of them.
  if (kind === 'local-folder') return (await import('./local.js')).localCollection();
  if (kind === 'ingest') return (await import('./ingest.js')).ingestCollection();
  return (await import('./backend.js')).backendCollection();
}

export type CollectionLaunch = 'session-proxy' | 'none' | null;

/** The collection a process resolved, with the kind of launch whose destination it answers with. */
export type ResolvedCollection = AnalyticsCollection & { launch: CollectionLaunch };

/** How a process collects: the launch decides when it names a destination, else the machine's collection kind. */
export function collectionMode(kind: AnalyticsCollection['kind'], launch: CollectionLaunch): 'otel' | 'local' | 'none' {
  if (launch === 'session-proxy') return 'otel';
  if (launch === 'none') return 'none';
  return kind === 'local' ? 'local' : 'otel';
}

/**
 * The collection of a hook and a launch: the machine's (`backgroundCollection`), answering with the launch's own
 * destination when the launch's env names one (a session proxy's, or a JWT launch's do-not-send one). Reads no
 * credentials and no daemon state.
 */
export async function resolveCollection(): Promise<ResolvedCollection> {
  const collection = await backgroundCollection();
  const launch = destinationFromEnv(process.env);
  if (launch === null) return { ...collection, launch: null };
  // A JWT launch's do-not-send destination answers under the backend policy: nothing is collected for it, so there is
  // no session to "always track", no gate of the always-tracked policy to run and no exclusion mark to write.
  if (launch.source === 'none') return { ...collection, launch: 'none', destination: async () => launch, hookPolicy: () => new BackendPolicy() };
  // The launch's own destination answers, under the policy that always tracks it: no daemon state is read for it.
  return { ...collection, launch: 'session-proxy', destination: async () => launch, hookPolicy: () => new SessionProxyPolicy() };
}
