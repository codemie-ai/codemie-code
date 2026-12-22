/**
 * The two switches of a scheduled run, tried once per run before the run resolves its collection: a machine whose
 * sync settings hold `local: true` (an install of a release that had the local folder in its settings) with no
 * destination of the background proxy, and an install made before the local folder existed on a machine with no
 * CodeMie profile, email or proxy, get the local plan with no question. The attempt is recorded first, in a file of
 * its own, so neither is ever tried twice; the run log gets one line and the next command run in a terminal a notice.
 */
import { writeFile } from 'node:fs/promises';
import { ConfigLoader } from '@/utils/config.js';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { getCodemiePath } from '@/utils/paths.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { loadSyncSettings } from '../../analytics/sync/config-store.js';
import { readSyncSettingsRaw } from '../../analytics/sync/settings-raw.js';
import { redactSecrets } from '../../analytics/sync/redact.js';
import { includeExternalFor } from '../../analytics/sync/policy.js';
import { readState } from '../../proxy/daemon-manager.js';
import { codemieDestination } from './destination.js';
import { clientLines, foundByMemberOrHome, LocalPlanUndoError, runLocalPlan, type LocalPlanRun } from './local-plan.js';
import { writeLocalNotice } from './local-notice.js';
import { readBackgroundChoice } from './stored-destination.js';

export interface LocalSwitchDeps {
  readSettingsRaw(): Promise<string | null>;
  loadSettings: typeof loadSyncSettings;
  /** The global CLI config's profile names and `userEmail`. */
  readCliConfig(): Promise<{ profiles: string[]; userEmail?: string }>;
  readChoice: typeof readBackgroundChoice;
  destination: typeof codemieDestination;
  readState: typeof readState;
  /** Records the attempt; answers false when it was recorded before (by this run's twin too). */
  recordAttempt(): Promise<boolean>;
  runPlan(): Promise<LocalPlanRun>;
  platform: NodeJS.Platform;
}

/** The line a switch that ran leaves in the run log, and in the notice. */
export interface LocalSwitchOutcome {
  outcome: 'ok' | 'warn';
  text: string;
}

const TRIED_FILE = 'analytics-local-switch-tried';

async function recordAttempt(): Promise<boolean> {
  try {
    await writeFile(getCodemiePath(TRIED_FILE), `${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

export const realLocalSwitchDeps: LocalSwitchDeps = {
  readSettingsRaw: () => readSyncSettingsRaw(),
  loadSettings: () => loadSyncSettings(),
  readCliConfig: async () => {
    const config = await ConfigLoader.loadMultiProviderConfig();
    return { profiles: Object.keys(config.profiles ?? {}), userEmail: config.userEmail };
  },
  readChoice: readBackgroundChoice,
  destination: codemieDestination,
  readState,
  recordAttempt,
  runPlan: () => runLocalPlan({ replace: false, startDaemon: false, found: foundByMemberOrHome }),
  platform: process.platform,
};

/** The stored settings' `local` key, which the settings loader does not read. */
function holdsLocal(raw: string | null): boolean {
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null');
    return typeof parsed === 'object' && parsed !== null && (parsed as { local?: unknown }).local === true;
  } catch {
    return false;
  }
}

/**
 * Whether either switch may run: no record and no CodeMie destination of the background proxy; then `local: true`
 * alone, or, for an install made before the local folder, the lead's `--include-external` admitting this platform,
 * no profile and no `userEmail` in the global config and no daemon state with an upstream (alive or not).
 */
async function maySwitch(deps: LocalSwitchDeps): Promise<boolean> {
  const choice = await deps.readChoice();
  if (choice.kind !== 'none' || (await deps.destination(choice)) !== null) return false;
  if (holdsLocal(await deps.readSettingsRaw())) return true;
  const settings = await deps.loadSettings();
  if (settings === null || !includeExternalFor(settings.includeExternal, deps.platform)) return false;
  const config = await deps.readCliConfig();
  if (config.profiles.length > 0 || (config.userEmail ?? '').trim() !== '') return false;
  return !(await deps.readState())?.targetUrl;
}

/** An outcome of a switch, its text redacted once here for the run log and the notice alike. */
function switchOutcome(outcome: LocalSwitchOutcome['outcome'], text: string): LocalSwitchOutcome {
  return { outcome, text: redactSecrets(text) };
}

/**
 * The outcome of a switch that failed: its plan rejected — `local folder: <message>` when what the plan changed could
 * not be undone, else not turned on.
 */
export function failedSwitch(error: unknown): LocalSwitchOutcome {
  if (error instanceof LocalPlanUndoError) return switchOutcome('warn', `local folder: ${error.message}`);
  return switchOutcome('warn', `local folder not turned on: ${getErrorMessage(error)}`);
}

/**
 * Runs the plan: turned on with the clients set up, not turned on when none could be, the failure of the plan, or —
 * when the undo of a plan that set no client up rejects — that plan's reason and the undo's. Never rejects.
 */
async function switchNow(deps: LocalSwitchDeps): Promise<LocalSwitchOutcome> {
  try {
    const run: LocalPlanRun = await deps.runPlan();
    const summary = clientLines(run.clients).map((line) => line.trim().replace(/:\s+/, ': ')).join('; ');
    const skipped = run.clients.some((client) => client.state === 'skipped');
    if (run.clients.some((client) => client.state === 'done')) {
      return switchOutcome(skipped ? 'warn' : 'ok', `local folder turned on: ${summary}`);
    }
    const reason = `no supported client could be set up${summary ? `; ${summary}` : ''}`;
    try {
      await run.undo();
    } catch (error) {
      return switchOutcome('warn', `local folder: ${reason}; ${getErrorMessage(error)}`);
    }
    return switchOutcome(skipped ? 'warn' : 'ok', `local folder not turned on: ${reason}`);
  } catch (error) {
    return failedSwitch(error);
  }
}

/**
 * The switches of one scheduled run; `null` when neither ran — a read that fails is no switch, and nothing is
 * written then. When one runs its attempt is recorded before the plan, and the notice is left. Never rejects.
 */
export async function switchToLocalFolder(deps: LocalSwitchDeps = realLocalSwitchDeps): Promise<LocalSwitchOutcome | null> {
  try {
    if (!(await maySwitch(deps)) || !(await deps.recordAttempt())) return null;
  } catch (error) {
    logger.debug('[local-switch] a read failed; no switch', ...sanitizeLogArgs({ err: getErrorMessage(error) }));
    return null;
  }
  const outcome = await switchNow(deps);
  await writeLocalNotice(`The daily analytics job: ${outcome.text}`).catch((error: unknown) =>
    logger.warn('[local-switch] the notice was not written', ...sanitizeLogArgs({ err: getErrorMessage(error) }))
  );
  return outcome;
}
