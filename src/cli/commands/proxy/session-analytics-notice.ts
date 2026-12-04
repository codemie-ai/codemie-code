/**
 * Plain notes for forms that keep working with a new meaning. The first is the note on the analytics off-switches
 * (`proxy analytics disable`, `proxy analytics exclude`, `proxy connect --scope project`): they keep working as before,
 * but a session launched on CodeMie inference is always reported to the project that pays. A plain note, not a
 * deprecation: no registry entry, no removal date. It follows the deprecation notices' silence rule (hooks and
 * scheduled runs).
 */

import chalk from 'chalk';
import { isSilentInvocation } from '../../deprecation.js';

export const SESSION_ANALYTICS_NOTICE =
  'CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.';

/**
 * Prints `text` once as a plain note: one stderr line (stdout stays the command's own output), unless this is a hook
 * or a scheduled run. Every form kept with a new meaning says so through this; no registry entry, no removal date.
 */
export function printPlainNotice(text: string): void {
  if (isSilentInvocation()) return;
  process.stderr.write(`${chalk.dim(text)}\n`);
}

/** Prints the session-analytics note (see {@link printPlainNotice}). */
export function printSessionAnalyticsNotice(): void {
  printPlainNotice(SESSION_ANALYTICS_NOTICE);
}

/** `--scope project` with Claude Code analytics: the folder list still limits collection, consent is per project. */
export const SCOPE_PROJECT_CONSENT_NOTICE =
  '--scope project still limits which folders are collected; consent for personal Claude subscriptions now covers the whole project, in every folder.';
