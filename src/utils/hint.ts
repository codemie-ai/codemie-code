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
 * One value as a single shell word for a printed, copy-pasteable command: as is when plain, else quoted for the shell
 * of the platform — single quotes on POSIX (an embedded `'` closed, escaped and reopened), double quotes on Windows,
 * where cmd.exe keeps single quotes as part of the value (an embedded `"` doubled). A value read from a file may carry
 * spaces or shell metacharacters.
 */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (PLAIN_SHELL_WORD.test(value)) return value;
  return platform === 'win32' ? `"${value.replace(/"/g, '""')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}
