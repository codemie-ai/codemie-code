/**
 * The analytics values a background daemon is started with: its sync API URL (the environment it reports to) and its
 * sync CodeMie URL (where its forwarding login is looked up). They come from the stored destination (`proxy connect`),
 * so a hook cold start, and `proxy start|restart --profile` on a machine whose record is not the local folder, never
 * move where background sessions are reported; over the local folder those two write the project record themselves,
 * passing it here as `override`.
 *
 * The daemon's upstream (target URL, provider, model, profile name) and its request project stay the profile's (a cold
 * start: the state's): that project is the attribution header of proxied model requests (`header-injection.plugin.ts`)
 * and never follows the stored destination. The stored destination's project is an analytics-only value, read by value
 * by the analytics paths themselves (the hook's stamp, the Cowork producer, the held-batch replay), never handed to the
 * daemon as its project.
 *
 * Kept free of the connect machinery: the hook cold start imports it.
 */
import { ConfigurationError } from '@/utils/errors.js';
import { readStoredDestination, storedDestinationPath, type StoredDestination } from './stored-destination.js';

export interface DaemonAnalytics {
  syncApiUrl?: string;
  syncCodeMieUrl?: string;
}

/** The profile values a daemon used before the stored destination (a loaded config satisfies it). */
export interface DaemonAnalyticsProfile {
  ssoConfig?: { apiUrl?: string };
  codeMieUrl?: string;
}

/** A stored destination as daemon values: its environment is the sync API URL, its login address the sync CodeMie URL. */
function fromDestination(destination: Omit<StoredDestination, 'savedAt'>): DaemonAnalytics {
  return { syncApiUrl: destination.environmentUrl, syncCodeMieUrl: destination.loginUrl };
}

/**
 * `override` when given (the destination `proxy connect` is saving), else the stored destination, else — only when
 * none is stored — the profile's own values. An unreadable stored destination throws a `ConfigurationError` naming the
 * file: a reader never falls back to the profile then.
 */
export async function daemonAnalyticsOf(
  config: DaemonAnalyticsProfile,
  override?: Omit<StoredDestination, 'savedAt'>
): Promise<DaemonAnalytics> {
  if (override) return fromDestination(override);
  const stored = await readStoredDestination();
  if (stored.kind === 'stored') return fromDestination(stored.value);
  if (stored.kind === 'unreadable') {
    throw new ConfigurationError(
      `The background destination record is unreadable: ${storedDestinationPath()}. ` +
        'Fix or delete it, then run codemie proxy connect.'
    );
  }
  return { syncApiUrl: config.ssoConfig?.apiUrl, syncCodeMieUrl: config.codeMieUrl };
}
