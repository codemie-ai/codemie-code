import type { DaemonState } from './daemon-manager.js';
import { comparePrereleaseVersions } from '../../../utils/version-utils.js';

/**
 * The consent protocol a daemon of this CLI enforces, written into its state. Bumped when a daemon of an earlier
 * protocol cannot enforce what this CLI records (protocol 1: the project-level consent answer, a stored "no" included).
 */
export const DAEMON_CONSENT_PROTOCOL = 1;

/**
 * Whether the daemon was started by an older CLI version than this one, by its version alone: a state without
 * `version` is. Otherwise a state is not older when this CLI's own version is unreadable or either version is not
 * `x.y.z` with an optional pre-release suffix and build metadata; it is when its version is lower by semantic-version
 * precedence. What depends only on the daemon's version (how it records deliveries) uses this; what depends on the
 * consent answers it enforces uses `isOlderDaemon`.
 */
export async function isOlderVersionDaemon(state: Pick<DaemonState, 'version'>): Promise<boolean> {
  if (state.version === undefined) return true;
  // Loaded on first use: the many importers of this module need none of the updater's dependencies.
  const { getCurrentCliVersion } = await import('../../../utils/cli-updater.js');
  const own = await getCurrentCliVersion();
  if (!own || typeof state.version !== 'string') return false;
  return comparePrereleaseVersions(state.version, own) === -1;
}

/**
 * Whether the daemon cannot enforce the consent answers this CLI records: its consent protocol is missing, not a number
 * or below `DAEMON_CONSENT_PROTOCOL`. Its version does not count: a daemon of an earlier version at the current protocol
 * enforces a stored "no" itself. What depends on consent enforcement (killing a daemon instead of letting it run its
 * final spool flush, replacing it before a refusal is stored) uses this.
 */
export function lacksConsentProtocol(state: Pick<DaemonState, 'consentProtocol'>): boolean {
  return typeof state.consentProtocol !== 'number' || state.consentProtocol < DAEMON_CONSENT_PROTOCOL;
}

/**
 * Whether the daemon cannot do what this CLI's daemon does and is replaced: one started by an older CLI version
 * (`isOlderVersionDaemon`), or one whose consent protocol is missing, not a number or below `DAEMON_CONSENT_PROTOCOL`
 * (it cannot enforce the consent answers this CLI records, even at the same version).
 */
export async function isOlderDaemon(state: Pick<DaemonState, 'version' | 'consentProtocol'>): Promise<boolean> {
  if (state.version === undefined) return true;
  if (lacksConsentProtocol(state)) return true;
  return isOlderVersionDaemon(state);
}
