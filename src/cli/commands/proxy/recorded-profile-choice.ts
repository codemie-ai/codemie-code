/**
 * The record branch of `codemie proxy connect`'s profile choice (EPMCDME-19029): what connect does when the profile an
 * earlier connection recorded is not the SSO-backed active profile, the list it may show, and the note it prints with
 * the `Using profile` line. `chooseConnectProfile` (`connect-destination.ts`) calls in here; nothing here writes.
 */
import { ConfigLoader } from '@/utils/config.js';
import { ProviderRegistry } from '@/providers/index.js';
import { ConfigurationError } from '@/utils/errors.js';
import { renderHint } from '@/utils/hint.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import type { StoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isDaemonAlive, readState } from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import type { ConnectDestinationOptions, ConnectProfileChoice, LoadedProfileConfig } from './connect-destination.js';

/** Why a recorded profile was used over the SSO-backed active profile; printed with the `Using profile` line. */
export interface RecordedProfileNote {
  /** The SSO-backed active profile that was not used. */
  active: string;
  destinationStored: boolean;
  /** The user chose the recorded (or running) profile in the list. */
  keptAtPrompt: boolean;
}

/**
 * The reason a recorded profile was used over the SSO-backed active profile, shown after the `Using profile` line with
 * or without `--verbose`; '' when there is no note. `profile` is the profile used.
 */
export function recordedProfileHint(profile: string, note: RecordedProfileNote | undefined): string {
  if (!note) return '';
  const active = sanitizeDisplayText(note.active);
  return (
    `(from the existing proxy connection; the active profile is "${active}". To use it: codemie proxy connect --profile ${active})` +
    (note.destinationStored ? ' Background analytics still go to the saved destination.' : '') +
    (note.keptAtPrompt ? ` To stop this question: codemie profile switch ${sanitizeDisplayText(profile)}` : '')
  );
}

/** The active profile by name, loaded the way the active-profile resolution loads it, and whether it is SSO-backed. */
export interface ActiveSsoProfile {
  name: string;
  config: LoadedProfileConfig;
  isSso: boolean;
}

/**
 * The active profile by name and whether it is SSO-backed; `null` when no profile is named active or it cannot be
 * loaded. Never throws: the record branch of `chooseConnectProfile` only compares against it.
 */
export async function activeSsoProfile(): Promise<ActiveSsoProfile | null> {
  try {
    const name = await ConfigLoader.getActiveProfileName(process.cwd());
    if (!name) return null;
    const config = await ConfigLoader.load(process.cwd(), { name });
    return { name, config, isSso: ProviderRegistry.getProvider(config.provider ?? '')?.authType === 'sso' };
  } catch (error) {
    logger.debug('[connect] active profile not resolvable', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** How {@link promptForProfile} words its list: the question, a label per profile name, and the preselected name. */
export interface ProfilePromptOptions {
  message?: string;
  /** The text shown for a profile name; the answer stays the name. */
  labels?: Record<string, string>;
  /** Preselected in place of the active profile. */
  preselect?: string;
}

/**
 * The SSO-backed profile picked from a list (the active one preselected, unless `options.preselect` names another);
 * throws when no prompt can be shown. Ctrl+C and Ctrl+D choose nothing: installed inquirer neither rejects on
 * Ctrl+C (it closes its readline, then re-raises SIGINT) nor settles when its readline closes on Ctrl+D, so the
 * readline close and a prompt-scoped SIGINT listener own both, with a ref'd keep-alive so the event loop cannot
 * drain first.
 */
export async function promptForProfile(names: string[], commandExample: string, options: ProfilePromptOptions = {}): Promise<string> {
  if (isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      `Several SSO-backed profiles can report background analytics: ${names.join(', ')}.\n` +
      renderHint({ reason: 'Choose one', command: `${commandExample} --profile <name>` })
    );
  }
  const active = options.preselect ?? (await ConfigLoader.getActiveProfileName(process.cwd()).catch(() => null));
  // Imported here, before the listeners below: connect loads this module whether or not a list is shown.
  const inquirer = (await import('inquirer')).default;
  let chooseNothing: () => void = () => undefined;
  const interrupted = new Promise<null>((resolve) => {
    chooseNothing = (): void => resolve(null);
  });
  process.on('SIGINT', chooseNothing);
  const keepAlive = setInterval(() => undefined, 1 << 30);
  try {
    const asked = inquirer.prompt<{ profile: string }>([
      {
        type: 'list',
        name: 'profile',
        message: options.message ?? 'Which profile should background sessions be reported with?',
        default: active && names.includes(active) ? active : names[0],
        choices: names.map((name) => ({ name: options.labels?.[name] ?? name, value: name })),
      },
    ]);
    // An answered prompt also closes its readline, after the answer is stored: only a close without one chooses nothing.
    // On Ctrl+D inquirer's own cleanup never runs, so drop its exit hook: it would re-raise SIGINT as the CLI exits.
    const ui = (asked as unknown as { ui?: PromptUi }).ui;
    ui?.rl?.once('close', () => {
      if (ui.answers && 'profile' in ui.answers) return;
      if (ui.onForceClose) process.removeListener('exit', ui.onForceClose);
      chooseNothing();
    });
    const answer = await Promise.race([asked, interrupted]);
    if (answer === null) throw new ConfigurationError('No profile was chosen. Nothing was changed.');
    return answer.profile;
  } catch (error) {
    // A closed prompt (Ctrl+C) chooses nothing: connect stops before any side effect, as a declined confirmation does.
    if (error instanceof Error && (error.name === 'ExitPromptError' || error.name === 'AbortPromptError')) {
      throw new ConfigurationError('No profile was chosen. Nothing was changed.');
    }
    throw error;
  } finally {
    clearInterval(keepAlive);
    process.removeListener('SIGINT', chooseNothing);
  }
}

/** The part of the UI installed inquirer attaches to its prompt promise (`promise.ui`) that {@link promptForProfile} reads. */
interface PromptUi {
  rl?: { once(event: 'close', listener: () => void): unknown };
  answers?: Record<string, unknown>;
  /** Registered on process `exit`; it closes the UI and re-raises SIGINT. */
  onForceClose?: () => void;
}

export interface RecordedProfileDecision {
  recorded: string;
  active: ActiveSsoProfile;
  stored: StoredDestination | null;
  opts: ConnectDestinationOptions;
  example: string;
  /** Today's record branch: the recorded profile, loaded from the folder it resolves in. */
  fromRecord: () => Promise<ConnectProfileChoice>;
  /** Another profile by name (the running daemon's, picked in the list), resolved as `--profile` resolves it. */
  fromProfile: (name: string) => Promise<LoadedProfileConfig>;
}

/** The profile of the running daemon of a profile (not the local folder's); `undefined` when none runs. */
async function runningDaemonProfile(): Promise<string | undefined> {
  try {
    const state = await readState();
    if (!state || !isProfileDaemon(state) || !state.profile) return undefined;
    return (await isDaemonAlive(state)) ? state.profile : undefined;
  } catch (error) {
    logger.debug('[connect] running daemon not readable', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    return undefined;
  }
}

/** `, reports to <project>` for profile `name` (as `destinationOfProfile` takes it); '' when none or unreadable. */
async function reportsToSuffix(name: string, config?: LoadedProfileConfig): Promise<string> {
  try {
    const loaded = config ?? (await ConfigLoader.load(process.cwd(), { name }));
    const project = (await ConfigLoader.analyticsProjectOf(name))?.trim() || loaded.codeMieProject?.trim();
    return project ? `, reports to ${sanitizeDisplayText(project)}` : '';
  } catch (error) {
    logger.debug('[connect] project of a profile not readable', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    return '';
  }
}

/**
 * The record branch when the recorded profile is not the SSO-backed active one, in this order:
 * 1. the setup reconnect (`keepRecordedProfile`) or a stored destination keeps the recorded profile, with a note naming
 *    the active one — even when a daemon runs on the active profile;
 * 2. a daemon running on the active profile keeps it, with no question;
 * 3. `--yes` or no terminal keeps the recorded profile, with the note;
 * 4. otherwise one list asks: the active profile (preselected) or the running daemon's profile, else the recorded one.
 */
export async function chooseOverRecordedProfile(d: RecordedProfileDecision): Promise<ConnectProfileChoice> {
  const { recorded, active, stored, opts } = d;
  const note = (keptAtPrompt: boolean): RecordedProfileNote => ({ active: active.name, destinationStored: Boolean(stored), keptAtPrompt });
  const keepRecord = async (): Promise<ConnectProfileChoice> => ({ ...(await d.fromRecord()), recordNote: note(false) });
  if (stored || opts.keepRecordedProfile) return keepRecord();

  const running = await runningDaemonProfile();
  if (running === active.name) return { config: active.config, profileSource: 'active', stored };
  if (opts.yes || isNonInteractiveEnvironment()) return keepRecord();

  const other = running ?? recorded;
  const labels = {
    [active.name]: `${sanitizeDisplayText(active.name)} — active profile${await reportsToSuffix(active.name, active.config)}`,
    // `running proxy` names a third profile only; a proxy running on the recorded profile is still the last connect.
    [other]: `${sanitizeDisplayText(other)} — ${other !== recorded ? 'running proxy' : 'last connect'}${await reportsToSuffix(other)}`,
  };
  const picked = await promptForProfile([active.name, other], d.example, {
    message: 'Which profile should connect use?',
    preselect: active.name,
    labels,
  });
  if (picked === active.name) return { config: active.config, profileSource: 'active', stored };
  if (picked === recorded) return { ...(await d.fromRecord()), recordNote: note(true) };
  return { config: await d.fromProfile(picked), profileSource: 'chosen', stored, recordNote: note(true) };
}
