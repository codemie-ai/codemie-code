/**
 * Show what an action touches, then go on only with a yes: `--yes`, a Confirm, or (deprecated) a run without a
 * terminal. Shared by commands that act on what they listed (`proxy analytics resend`, `proxy disconnect`).
 */
import { deprecate, type DeprecationEntry } from '@/cli/deprecation.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { confirmReplace } from './connect-destination.js';

export interface ConfirmActionOptions {
  /** Lines printed before anything is decided (callers sanitize what they print). */
  show: string[];
  /** The Confirm / Decline question asked in a terminal. */
  question: string;
  /** `--yes`: go on without asking. */
  yes: boolean;
  /**
   * The notice of a run without a terminal and without `--yes`, which still goes on while the entry is registered.
   * There is no run-time date check: the release gate (`findPastDue`) fails a build that still registers the entry after its removal date, which forces the removal in code.
   */
  unattended: DeprecationEntry;
}

/** Prints `show`; true with `yes`, true with the deprecation notice when no terminal can answer, else the answer. */
export async function confirmAction(opts: ConfirmActionOptions): Promise<boolean> {
  for (const line of opts.show) console.log(line);
  if (opts.yes) return true;
  if (isNonInteractiveEnvironment()) {
    deprecate(opts.unattended);
    return true;
  }
  return confirmReplace(opts.question);
}
