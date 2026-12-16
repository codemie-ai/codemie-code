import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';

/**
 * Whether the sites of a hook with `destination` take their facts from the background daemon's state: only for the
 * background destination, or when none was resolved (as before the destination existed). A session-proxy destination
 * carries its own facts and a do-not-send (`none`) destination needs none, so neither reads, starts or falls back to the
 * daemon.
 */
export function readsDaemonState(destination: AnalyticsDestination | null | undefined): boolean {
  return !destination || destination.source === 'background';
}
