/**
 * The install Claude Code's hooks run: the Node and the `codemie` its recorded hook command names.
 */
import { isAbsoluteCodemiePath, parseHookCommandHead } from '@/utils/hook-command.js';
import { readCodemieHookCommand } from './claude-code-otlp.js';

/**
 * The Node and the absolute `codemie` the first codemie hook command in `~/.claude/settings.json` runs: `script` — a
 * shim, a `codemie.cmd`, or the script of a `node` + script pair; `node` — that pair's Node, else null. Null: not
 * connected (`hasClaudeCodeOtlpHooks`), or a bare `codemie hook …` resolved through `PATH` when it runs. Never
 * throws, writes nothing.
 */
export async function readClaudeCodeHookCommand(): Promise<{ node: string | null; script: string } | null> {
  const command = await readCodemieHookCommand();
  const paths = command ? parseHookCommandHead(command)?.paths : undefined;
  const script = paths?.[paths.length - 1];
  if (paths === undefined || script === undefined || !isAbsoluteCodemiePath(script)) return null;
  return { node: paths.length === 2 ? paths[0] : null, script };
}

/** The absolute `codemie` Claude Code's hooks run ({@link readClaudeCodeHookCommand}'s script), or null. Never throws, writes nothing. */
export async function readClaudeCodeHookInstall(): Promise<string | null> {
  return (await readClaudeCodeHookCommand())?.script ?? null;
}
