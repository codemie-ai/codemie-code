/**
 * The one-time notice of a switch a scheduled run made: the next interactive command tells the developer once, on
 * stderr — a command's stdout is its own (a completion script a shell evaluates, an ACP or MCP stream, JSON).
 */
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { readSyncSettingsRaw, restoreSyncSettingsRaw } from '../../analytics/sync/config-store.js';
import { storedKeys } from './local-switch.js';

/** The notice's one line: what the scheduled run turned on, and the commands that show it and turn it off. */
export const NOTICE_TEXT =
  'Local analytics mode was turned on by a scheduled run of `codemie analytics sync`: Claude Code and Copilot sessions on this machine are gathered into the local folder and delivered by the daily job. `codemie analytics sync status` shows it; `codemie analytics sync uninstall` turns it off.';

/** What the notice reads, writes and prints through; a test hands its own. */
export interface SwitchNoticeDeps {
  readSettingsRaw(): Promise<string | null>;
  writeSettingsRaw(raw: string): Promise<void>;
  /** Writes the notice where a developer reads it and no program does. */
  print(text: string): void;
  /** A developer is at the terminal: neither stdout nor stderr is piped or redirected. */
  interactive(): boolean;
}

const realDeps: SwitchNoticeDeps = {
  readSettingsRaw: () => readSyncSettingsRaw(),
  writeSettingsRaw: (raw) => restoreSyncSettingsRaw(raw),
  print: (text) => console.error(text),
  interactive: () => process.stdout.isTTY === true && process.stderr.isTTY === true,
};

/** The commands whose output a program reads whatever the terminal: a hook, a completion script, the MCP stdio proxy. */
const MACHINE_READ_COMMANDS: readonly string[] = ['hook', 'completion', 'mcp-proxy'];

/**
 * Where a line would break a machine reader or the job itself: a machine-read command, a scheduled run, `--json`, and
 * every run whose output is piped or redirected. The notice waits for the next interactive command.
 */
function staysSilent(context: { command: string; json: boolean }, deps: SwitchNoticeDeps): boolean {
  const [name] = context.command.split(' ');
  return context.json || MACHINE_READ_COMMANDS.includes(name) || context.command.includes('--scheduled') || !deps.interactive();
}

/**
 * Prints the notice on stderr when the sync settings hold `localSwitchNotice` and `local`, and clears the field
 * (keeping every other key); a field left with no `local` (a `proxy connect` left the mode) is cleared without
 * printing. Silent and uncleared, with nothing read, for `hook`, `completion`, `mcp-proxy`, a scheduled run, `--json`
 * and a run with no terminal on stdout and stderr. With no field set it reads once and writes nothing. Never throws.
 */
export async function printSwitchNoticeOnce(
  context: { command: string; json: boolean },
  deps: SwitchNoticeDeps = realDeps
): Promise<void> {
  if (staysSilent(context, deps)) return;
  try {
    const keys = storedKeys(await deps.readSettingsRaw());
    if (keys.localSwitchNotice !== true) return;
    const { localSwitchNotice: _told, ...rest } = keys;
    await deps.writeSettingsRaw(`${JSON.stringify(rest, null, 2)}\n`);
    if (keys.local === true) deps.print(NOTICE_TEXT);
  } catch (error) {
    logger.debug(
      '[switch-notice] the notice was not handled',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
  }
}
