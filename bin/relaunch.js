/**
 * Relaunch marker for the codemie launcher.
 *
 * Until this release, a startup auto-update replaced the package files in place and the launcher
 * then ran the same command again in a child process marked with {@link RELAUNCH_MARKER}. Updates
 * now install into their own version folder in the background and nothing relaunches. The update
 * from an older release into this one still runs the old launcher, which relaunches into this one,
 * so this launcher keeps consuming the marker.
 *
 * Remove this file (and `consumeRelaunchMarker` in bin/codemie.js) in the release after the one
 * that drops the relaunch: by then no launcher that relaunches can update into the running one.
 *
 * Imports nothing, and never anything under `dist/`.
 */

/** Set by an older launcher on the child it relaunched; that child skips the update check. */
export const RELAUNCH_MARKER = 'CODEMIE_UPDATE_RELAUNCHED';

/**
 * Read and delete the marker from env; true when it was set.
 * Call before any dynamic import of dist, so nothing downstream sees or inherits it.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function consumeRelaunchMarker(env = process.env) {
  const wasSet = env[RELAUNCH_MARKER] === '1';
  delete env[RELAUNCH_MARKER];
  return wasSet;
}
