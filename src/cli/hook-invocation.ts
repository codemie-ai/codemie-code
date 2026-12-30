/**
 * Whether argv is a `codemie hook` run. No imports: the CLI entry calls it before loading anything else, so a hook
 * (started on every agent tool call) never pays for the command tree.
 */
export function isHookInvocation(argv: readonly string[]): boolean {
  // `--task` hands any invocation to the built-in agent (see main.ts), so it is not a hook run
  return argv[2] === 'hook' && !argv.includes('--task');
}
