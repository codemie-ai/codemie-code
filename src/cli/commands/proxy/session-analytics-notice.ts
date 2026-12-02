/**
 * The note on the analytics off-switches (`proxy analytics disable`, `proxy analytics exclude`,
 * `proxy connect --scope project`): they keep working as before, but a session launched on CodeMie
 * inference is always reported to the project that pays. A plain note, not a deprecation: no registry
 * entry, no removal date. It follows the deprecation notices' silence rule (hooks and scheduled runs).
 */

import chalk from 'chalk';
import { isSilentInvocation } from '../../deprecation.js';

export const SESSION_ANALYTICS_NOTICE =
  'CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.';

/** Prints the notice once, as one stderr line (stdout stays the command's own output), unless this is a hook or a scheduled run. */
export function printSessionAnalyticsNotice(): void {
  if (isSilentInvocation()) return;
  process.stderr.write(`${chalk.dim(SESSION_ANALYTICS_NOTICE)}\n`);
}
