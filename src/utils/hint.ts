/** Inputs of a one-line fix hint: why, and either one command or a prose action. */
export interface HintAdvice {
  /** Why the user is seeing this, as a clause. */
  reason: string;
  /** A single runnable command that fixes it; wins over `action`. */
  command?: string;
  /** Prose guidance when no single command fixes it. */
  action?: string;
}

/** The one hint format of the CLI: `<reason> — run: <command>` or `<reason> — <action>`. */
export function renderHint(advice: HintAdvice): string {
  if (advice.command) return `${advice.reason} — run: ${advice.command}`;
  if (advice.action) return `${advice.reason} — ${advice.action}`;
  return advice.reason;
}

/** Characters a POSIX shell reads as part of a plain word: a value made only of them is printed as is. */
const PLAIN_SHELL_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;

/**
 * One value as a single shell word for a printed, copy-pasteable command: as is when plain, else single-quoted
 * (an embedded `'` closed, escaped and reopened). A value read from a file may carry spaces or shell metacharacters.
 */
export function shellArg(value: string): string {
  return PLAIN_SHELL_WORD.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
