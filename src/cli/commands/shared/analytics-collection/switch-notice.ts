/**
 * The one-time notice of a switch a scheduled run made: the next interactive command tells the developer once.
 */
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { readSyncSettingsRaw, restoreSyncSettingsRaw } from '../../analytics/sync/config-store.js';
import { storedKeys } from './local-switch.js';

export const NOTICE_TEXT =
  'Local analytics mode was turned on by a scheduled run of `codemie analytics sync`: Claude Code and Copilot sessions on this machine are gathered into the local folder and delivered by the daily job. `codemie analytics sync status` shows it; `codemie analytics sync uninstall` turns it off.';

export interface SwitchNoticeDeps {
  readSettingsRaw(): Promise<string | null>;
  writeSettingsRaw(raw: string): Promise<void>;
  print(text: string): void;
}

const realDeps: SwitchNoticeDeps = {
  readSettingsRaw: () => readSyncSettingsRaw(),
  writeSettingsRaw: (raw) => restoreSyncSettingsRaw(raw),
  print: (text) => console.log(text),
};

/** Where a line would break a machine reader or the job itself: the notice waits for the next interactive command. */
function staysSilent(context: { command: string; json: boolean }): boolean {
  return context.json || context.command === 'hook' || context.command.startsWith('hook ') || context.command.includes('--scheduled');
}

/**
 * Prints the notice when the sync settings hold `localSwitchNotice` and `local`, and clears the field (keeping every
 * other key); a field left with no `local` (a `proxy connect` left the mode) is cleared without printing. Silent and
 * uncleared for `hook`, a scheduled run and `--json`. With no field set it reads once and writes nothing. Never throws.
 */
export async function printSwitchNoticeOnce(
  context: { command: string; json: boolean },
  deps: SwitchNoticeDeps = realDeps
): Promise<void> {
  if (staysSilent(context)) return;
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
