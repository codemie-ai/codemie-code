/** The daemon's state `healthReason` while its in-process restart has no listener bound yet. */
export const RESTART_IN_PROGRESS_REASON = 'the in-process restart is in progress';

/** The prefix of the `healthReason` the daemon records when its in-process restart left no listener. */
export const RESTART_FAILED_PREFIX = 'the in-process restart failed:';

/** The prefix of the watcher's give-up text, recorded as the state's `healthReason`. */
export const GIVE_UP_PREFIX = 'Proxy did not recover after';

/**
 * The `healthReason` prefixes of a live daemon that may hold no listener: a stop on Windows reads a port that refuses
 * connections under one of them as not proven, never as a stale state.
 */
export const NO_LISTENER_REASONS = [RESTART_IN_PROGRESS_REASON, RESTART_FAILED_PREFIX, GIVE_UP_PREFIX];
