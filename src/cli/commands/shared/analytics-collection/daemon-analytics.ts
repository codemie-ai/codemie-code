/**
 * The analytics values a background daemon is started with: its project, its sync API URL (the environment it reports
 * to) and its sync CodeMie URL (where its forwarding login is looked up). The daemon's upstream (target URL, provider,
 * model, profile name) stays the profile's; these three come from the stored destination (`proxy connect`), so
 * `proxy start|restart --profile` and a hook cold start never move where background sessions are reported.
 *
 * Kept free of the connect machinery: the hook cold start imports it.
 */
import { ConfigurationError } from '@/utils/errors.js';
import { readStoredDestination, storedDestinationPath, type StoredDestination } from './stored-destination.js';

export interface DaemonAnalytics {
  project?: string;
  syncApiUrl?: string;
  syncCodeMieUrl?: string;
}

/** The profile values a daemon used before the stored destination (a loaded config satisfies it). */
export interface DaemonAnalyticsProfile {
  codeMieProject?: string | null;
  ssoConfig?: { apiUrl?: string };
  codeMieUrl?: string;
}

/** A stored destination as daemon values: its environment is the sync API URL, its login address the sync CodeMie URL. */
function fromDestination(destination: Omit<StoredDestination, 'savedAt'>): DaemonAnalytics {
  return {
    project: destination.project,
    syncApiUrl: destination.environmentUrl,
    syncCodeMieUrl: destination.loginUrl,
  };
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
  return {
    project: config.codeMieProject ?? undefined,
    syncApiUrl: config.ssoConfig?.apiUrl,
    syncCodeMieUrl: config.codeMieUrl,
  };
}
