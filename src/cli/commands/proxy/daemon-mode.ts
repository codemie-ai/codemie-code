import type { DaemonState } from './daemon-manager.js';

/** Whether `state` is the daemon of a profile: not the local folder's, not the ingest one (neither has a profile). */
export const isProfileDaemon = (state: DaemonState): boolean => state.mode === undefined;
