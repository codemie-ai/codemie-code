/**
 * Non-interactive environment detection
 *
 * Single source of truth for "can we prompt the user right now?".
 * Used to guard interactive prompts (e.g. inquirer) that would otherwise
 * hang or crash (ERR_USE_AFTER_CLOSE) when no TTY is attached to stdin
 * (CI, automation, piped input).
 */

/**
 * Returns true when the current process cannot receive interactive input,
 * i.e. process.stdin is not a TTY.
 */
export function isNonInteractiveEnvironment(): boolean {
  return !process.stdin.isTTY;
}

/** Shown when a command needs to read a pasted value and stdin or stdout is not a terminal. */
export const NO_TTY_MESSAGE =
  'Headless login needs an interactive terminal (stdin and stdout must both be a TTY).';

/** True when both stdin and stdout are terminals, so a no-echo prompt can run. */
export function hasInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
}

/**
 * Whether the launcher may show the one-time project prompt (EPMCDME-15411).
 * Not when a single task runs (`--task`), stdin or stdout is not a terminal, or
 * CODEMIE_NO_PROMPTS=1. Silent mode and the resume check keep their own rules.
 */
export function canPromptForProject(options: { task?: unknown } = {}): boolean {
  if (options.task) return false;
  if (process.env.CODEMIE_NO_PROMPTS === '1') return false;
  return Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
}

/**
 * The one no-prompt rule for commands that may need a sign-in: false when stdin
 * is not a TTY, CODEMIE_NO_PROMPTS=1, or an agent launched the run (CODEMIE_AGENT).
 */
export function canPromptUser(): boolean {
  if (isNonInteractiveEnvironment()) return false;
  if (process.env.CODEMIE_NO_PROMPTS === '1') return false;
  return !process.env.CODEMIE_AGENT;
}

/** Name of the variable that makes `codemie msgraph` refuse `--yes` writes; the launcher and the msgraph command both use it. */
export const MSGRAPH_HEADLESS_ENV = 'CODEMIE_MSGRAPH_HEADLESS';

/**
 * Whether a launch is one nobody can answer for msgraph writes: an explicit `--task`, an explicit `--silent`,
 * CODEMIE_NO_PROMPTS=1, the agent's own print mode (`-p` / `--print` passed through, as `codemie-claude -p`), or one
 * of its batch subcommands (`batchSubcommands` of its metadata, as `codemie-codex exec` or `codemie-opencode run`).
 * Unlike the four other "cannot ask" rules this one ignores the auto-silent of a non-TTY or ACP launch, so
 * interactive and ACP IDE sessions keep sending.
 */
export function isMsgraphHeadlessLaunch(
  options: { task?: unknown; silent?: unknown } = {},
  agentArgs: readonly string[] = [],
  batchSubcommands: readonly string[] = []
): boolean {
  const printMode = agentArgs.some((arg) => arg === '-p' || arg === '--print' || arg.startsWith('--print='));
  // An argument that names a batch subcommand counts wherever it stands: a flag value can come before it, and a
  // false match only keeps a write a draft.
  const batch = agentArgs.some((arg) => batchSubcommands.includes(arg));
  return Boolean(options.task) || Boolean(options.silent) || process.env.CODEMIE_NO_PROMPTS === '1' || printMode || batch;
}
