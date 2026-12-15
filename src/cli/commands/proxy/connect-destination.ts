/**
 * How `codemie proxy connect` chooses, confirms, resolves and saves the background destination: the profile connect
 * runs on and the destination by value. Choosing and confirming write nothing; `destinationSaver` is the one write,
 * which the caller runs once a target was wired, and only when `changed`. Over the local folder the project record is
 * written by the replacement (`local-replacement.ts`), which `proxy start | restart --profile` run too.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import { ConfigLoader } from '@/utils/config.js';
import { ProviderRegistry } from '@/providers/index.js';
import { resolveSSOAuthForUrl } from '@/providers/plugins/sso/auth/index.js';
import { withVerifiedOwner } from '@/providers/core/credential-owner.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { ConfigurationError } from '@/utils/errors.js';
import { renderHint } from '@/utils/hint.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { DEPRECATION_REMOVE_ON, deprecate, registerDeprecation, type DeprecationEntry } from '@/cli/deprecation.js';
import {
  readBackgroundChoice,
  readStoredDestination,
  sameDestination,
  storedDestinationPath,
  writeStoredDestination,
  type StoredDestination,
} from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isDaemonAlive, readConnectionRecord, readState } from './daemon-manager.js';
import { recordedProfileDir, type ProfileFoundIn } from './profile-scope.js';
import { ANALYTICS_AGGREGATES, type AnalyticsMember } from './analytics-clients.js';
import type { ConnectTargets, TargetResult } from './connect-orchestrator.js';
import { checkProjectAccess } from './project-access.js';

export { checkProjectAccess } from './project-access.js';

export type LoadedProfileConfig = Awaited<ReturnType<typeof ConfigLoader.load>>;

/** A destination as connect saves it (`savedAt` is set by the store). */
export type DestinationValue = Omit<StoredDestination, 'savedAt'>;

/** Where the profile connect runs on came from (the verbose `Using profile` line names it). */
export type ConnectProfileSource = 'explicit' | 'active' | 'record' | 'only' | 'chosen';

/** `without` keeps the matcher off every real command line. */
export const CONNECT_YES_WITHOUT_PROFILE_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy connect --yes without --profile',
  replacement: 'codemie proxy connect --yes --profile <name>',
  removeOn: DEPRECATION_REMOVE_ON,
};
// `--yes` stays offered; only its use without `--profile` (and with no destination stored) is deprecated. Registered
// when the connect command's modules load, since no `deprecatedOption` stub exists for a form that stays visible.
registerDeprecation(CONNECT_YES_WITHOUT_PROFILE_DEPRECATION);

/** How the verbose `Using profile` line names where the profile came from. */
export const PROFILE_SOURCE_LABELS: Record<ConnectProfileSource, string> = {
  explicit: '--profile',
  active: 'active profile',
  record: 'proxy connection',
  only: 'only SSO-backed profile',
  chosen: 'chosen',
};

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

/**
 * The background connectors: the targets the analytics aggregates set (Claude Code, the VS Code Claude Code extension,
 * Claude Desktop, Copilot Chat and Copilot CLI), whose sessions the proxy daemon collects. A connect with one of them
 * chooses, confirms and saves the background destination; one without (VS Code BYOK, Codex Desktop, oh-my-pi) runs on
 * its profile as before and saves none.
 */
const BACKGROUND_CONNECTORS: ReadonlySet<AnalyticsMember> = new Set(ANALYTICS_AGGREGATES.flatMap((aggregate) => aggregate.members));

/** Whether `targets` name a background connector (see {@link BACKGROUND_CONNECTORS}). */
export function hasBackgroundConnector(targets: ConnectTargets): boolean {
  return [...BACKGROUND_CONNECTORS].some((member) => targets[member]);
}

export interface ConnectDestinationOptions {
  profile?: string;
  yes: boolean;
  /** Client label and base command echoed in remediation messages. */
  clientLabel?: string;
  commandExample?: string;
  /** Never ask on the record branch: the recorded profile is kept (the `codemie setup` reconnect). */
  keepRecordedProfile?: boolean;
}

/** Why a recorded profile was used over the SSO-backed active profile; printed with the `Using profile` line. */
export interface RecordedProfileNote {
  /** The SSO-backed active profile that was not used. */
  active: string;
  destinationStored: boolean;
  /** The user chose the recorded (or running) profile in the list. */
  keptAtPrompt: boolean;
}

export interface ConnectProfileChoice {
  config: LoadedProfileConfig;
  profileSource: ConnectProfileSource;
  /** The stored destination, when one is stored. */
  stored: StoredDestination | null;
  /**
   * The folder the recorded profile was loaded from (`profileSource: 'record'`, the profile found), the working folder
   * included.
   */
  profileDir?: string;
  /** Where the recorded profile was found (`recordedProfileDir`); absent for a profile built from the record. */
  foundIn?: ProfileFoundIn;
  /** Set when the recorded profile was used while another SSO-backed profile is active. */
  recordNote?: RecordedProfileNote;
}

export interface ConnectDestination {
  config: LoadedProfileConfig;
  profileSource: ConnectProfileSource;
  destination: DestinationValue;
  /** The destination differs from what is stored (or nothing is stored): connect saves it. */
  changed: boolean;
  /** A stored destination is replaced: the daemon is restarted on the new one. */
  replaced: boolean;
}

const DEFAULT_LABEL = 'CodeMie';
const SSO_PROVIDER = 'ai-run-sso';
const DEFAULT_COMMAND = 'codemie proxy connect';

/** The names of the SSO-backed profiles the working directory sees (the ones connect can run on). */
export async function listSsoProfileNames(): Promise<string[]> {
  const profiles = await ConfigLoader.listProfiles(process.cwd());
  return profiles
    .filter(({ profile }) => ProviderRegistry.getProvider(profile.provider ?? '')?.authType === 'sso')
    .map(({ name }) => name);
}

type SsoProxyConfig = { config: LoadedProfileConfig; profileSource: 'explicit' | 'active' };

/**
 * `profileName`, loaded from `profileDir`, as the proxy's profile; throws, naming the SSO-backed profiles to try, when it
 * is not SSO-backed.
 */
async function explicitSsoProxyConfig(
  profileName: string,
  clientLabel: string,
  commandExample: string,
  profileDir: string = process.cwd()
): Promise<SsoProxyConfig> {
  const explicitConfig = await ConfigLoader.load(profileDir, { name: profileName });
  const explicitProvider = ProviderRegistry.getProvider(explicitConfig.provider ?? '');
  if (explicitProvider?.authType === 'sso') return { config: explicitConfig, profileSource: 'explicit' };

  const available = await listSsoProfileNames();
  const details = available.length > 0
    ? `Profiles to try:\n- ${available.join('\n- ')}`
    : renderHint({ reason: 'No SSO-backed CodeMie profiles were found', command: 'codemie setup' });

  throw new ConfigurationError(
    `Profile "${profileName}" cannot be used for ${clientLabel} proxy because it is not SSO-backed.\n\n` +
    `${renderHint({ reason: 'Use an SSO-backed profile', command: `${commandExample} --profile <name>` })}\n\n` +
    `${details}`
  );
}

/** The active profile as the proxy's profile; throws, with how to switch or name another, when it is not SSO-backed. */
async function activeSsoProxyConfig(clientLabel: string, commandExample: string): Promise<SsoProxyConfig> {
  // Resolve the active profile by name first so ConfigLoader.load()'s
  // profile-protection branch engages - otherwise env vars like
  // CODEMIE_BASE_URL silently clobber the profile's baseUrl below.
  const activeProfileName = await ConfigLoader.getActiveProfileName(process.cwd());
  const activeConfig = await ConfigLoader.load(
    process.cwd(),
    activeProfileName ? { name: activeProfileName } : undefined
  );
  const activeProvider = ProviderRegistry.getProvider(activeConfig.provider ?? '');
  if (activeProvider?.authType === 'sso') {
    return { config: activeConfig, profileSource: 'active' };
  }

  const available = await listSsoProfileNames();
  const providerName = activeConfig.provider ?? 'unknown';
  const details = available.length > 0
    ? `${renderHint({ reason: 'Switch to an SSO-backed profile', command: `codemie profile switch <codemie-profile> && ${commandExample}` })}\n\n` +
    `Or run once with a specific profile:\n` +
    `  ${commandExample} --profile <codemie-profile>\n\n` +
    `Profiles to try:\n- ${available.join('\n- ')}`
    : `No SSO-backed CodeMie profiles were found.\n\n` +
    renderHint({ reason: 'Set up a profile', command: 'codemie setup' });

  throw new ConfigurationError(
    `${clientLabel} proxy needs an SSO-backed CodeMie profile.\n` +
    `Current active profile: "${activeProfileName ?? 'unknown'}" (provider: ${providerName})\n\n` +
    `${details}`
  );
}

/** The active profile by name, loaded the way {@link activeSsoProxyConfig} loads it, and whether it is SSO-backed. */
interface ActiveSsoProfile {
  name: string;
  config: LoadedProfileConfig;
  isSso: boolean;
}

/**
 * The active profile by name and whether it is SSO-backed; `null` when no profile is named active or it cannot be
 * loaded. Never throws: the record branch of {@link chooseConnectProfile} only compares against it.
 */
async function activeSsoProfile(): Promise<ActiveSsoProfile | null> {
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

/**
 * Resolve an SSO-backed CodeMie profile for the proxy: `profileName` (loaded from `profileDir`, the working folder by
 * default), else the active profile. `commandExample` is the base command echoed back in remediation messages (e.g.
 * `codemie proxy connect --claude-desktop`).
 */
export async function resolveSsoProxyConfig(
  profileName: string | undefined,
  clientLabel: string,
  commandExample: string,
  profileDir?: string
): Promise<SsoProxyConfig> {
  return profileName
    ? explicitSsoProxyConfig(profileName, clientLabel, commandExample, profileDir)
    : activeSsoProxyConfig(clientLabel, commandExample);
}

/** How {@link promptForProfile} words its list: the question, a label per profile name, and the preselected name. */
interface ProfilePromptOptions {
  message?: string;
  /** The text shown for a profile name; the answer stays the name. */
  labels?: Record<string, string>;
  /** Preselected in place of the active profile. */
  preselect?: string;
}

/**
 * The SSO-backed profile picked from a list (the active one preselected, unless `options.preselect` names another);
 * throws when no prompt can be shown.
 */
async function promptForProfile(names: string[], commandExample: string, options: ProfilePromptOptions = {}): Promise<string> {
  if (isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      `Several SSO-backed profiles can report background analytics: ${names.join(', ')}.\n` +
      renderHint({ reason: 'Choose one', command: `${commandExample} --profile <name>` })
    );
  }
  const active = options.preselect ?? (await ConfigLoader.getActiveProfileName(process.cwd()).catch(() => null));
  try {
    const { profile } = await inquirer.prompt<{ profile: string }>([
      {
        type: 'list',
        name: 'profile',
        message: options.message ?? 'Which profile should background sessions be reported with?',
        default: active && names.includes(active) ? active : names[0],
        choices: names.map((name) => ({ name: options.labels?.[name] ?? name, value: name })),
      },
    ]);
    return profile;
  } catch (error) {
    // A closed prompt (Ctrl+C) chooses nothing: connect stops before any side effect, as a declined confirmation does.
    if (error instanceof Error && (error.name === 'ExitPromptError' || error.name === 'AbortPromptError')) {
      throw new ConfigurationError('No profile was chosen. Nothing was changed.');
    }
    throw error;
  }
}

/**
 * With no SSO-backed profile on the machine, in a terminal: asks to create one and, on yes, runs the SSO provider
 * set-up `codemie setup` runs, for a global profile. Whether the set-up ran. A set-up that fails or is cancelled has
 * shown its own error already: it throws one line that no analytics destination was saved (the set-up may have stored
 * a login or a profile before it stopped).
 */
async function offerSsoProfileSetup(): Promise<boolean> {
  if (isNonInteractiveEnvironment()) return false;
  if (!(await confirmReplace('No CodeMie SSO profile was found. Create one now?'))) return false;
  const setupSteps = ProviderRegistry.getSetupSteps(SSO_PROVIDER);
  if (!setupSteps) throw new ConfigurationError(`Provider "${SSO_PROVIDER}" does not have setup steps configured`);
  const { handlePluginSetup } = await import('@/cli/commands/setup.js');
  try {
    await handlePluginSetup(SSO_PROVIDER, setupSteps, null, false, 'global');
  } catch (error) {
    logger.debug('[connect] SSO profile set-up failed', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    throw new ConfigurationError('The SSO profile set-up did not finish. No analytics destination was saved.');
  }
  return true;
}

/**
 * The profile connect runs on (spec "Choosing it"), before any side effect. An unreadable stored destination refuses
 * here, naming the file. `--profile` wins; else the connection record's profile — not while the record is the local
 * folder —, loaded from the folder it resolves in (`recordedProfileDir`); a record's profile found nowhere, with a
 * destination stored, is built from that destination
 * (`profileConfigOfRecord`) and the stored destination kept with no request, as with a profile that is found; else, with
 * a destination stored, the active profile (the destination stays the stored one); else `--yes` takes the active
 * profile with the deprecation notice; else the only SSO-backed profile, or the one picked from a list. With no
 * SSO-backed profile and no `--yes`, in a terminal connect offers to create one (`offerSsoProfileSetup`) and goes on
 * with the profiles as they are after it: the one SSO-backed profile by its name, with a destination stored too (the
 * active profile may be another one), else as before.
 */
export async function chooseConnectProfile(opts: ConnectDestinationOptions): Promise<ConnectProfileChoice> {
  const read = await readStoredDestination();
  if (read.kind === 'unreadable') {
    throw new ConfigurationError(
      `The background destination record is unreadable: ${storedDestinationPath()}. Nothing was changed.\n` +
      renderHint({ reason: 'Fix or delete it, then retry', command: DEFAULT_COMMAND })
    );
  }
  const stored = read.kind === 'stored' ? read.value : null;
  const label = opts.clientLabel ?? DEFAULT_LABEL;
  const example = opts.commandExample ?? DEFAULT_COMMAND;

  if (opts.profile) {
    return { ...(await resolveSsoProxyConfig(opts.profile, label, example)), stored };
  }
  const record = (await readBackgroundChoice()).kind === 'local-folder' ? null : await readConnectionRecord();
  if (record?.profile) {
    const recorded = record.profile;
    const fromRecord = async (): Promise<ConnectProfileChoice> => {
      const found = await recordedProfileDir(recorded);
      if (stored && !found) {
        return { config: profileConfigOfRecord(recorded, stored), profileSource: 'record', stored };
      }
      const { config } = await resolveSsoProxyConfig(recorded, label, example, found?.profileDir);
      return { config, profileSource: 'record', stored, ...found };
    };
    const active = await activeSsoProfile();
    if (!active?.isSso || active.name === recorded) return fromRecord();
    return chooseOverRecordedProfile({ recorded, active, stored, opts, label, example, fromRecord });
  }
  if (stored) {
    if (!opts.yes && (await listSsoProfileNames()).length === 0 && (await offerSsoProfileSetup())) {
      const names = await listSsoProfileNames();
      if (names.length === 1) {
        const { config } = await resolveSsoProxyConfig(names[0], label, example);
        return { config, profileSource: 'only', stored };
      }
    }
    return { ...(await resolveSsoProxyConfig(undefined, label, example)), stored };
  }
  if (opts.yes) {
    deprecate(CONNECT_YES_WITHOUT_PROFILE_DEPRECATION);
    return { ...(await resolveSsoProxyConfig(undefined, label, example)), stored };
  }
  let names = await listSsoProfileNames();
  if (names.length === 0 && (await offerSsoProfileSetup())) names = await listSsoProfileNames();
  if (names.length === 0) {
    return { ...(await resolveSsoProxyConfig(undefined, label, example)), stored };
  }
  if (names.length === 1) {
    const { config } = await resolveSsoProxyConfig(names[0], label, example);
    return { config, profileSource: 'only', stored };
  }
  const { config } = await resolveSsoProxyConfig(await promptForProfile(names, example), label, example);
  return { config, profileSource: 'chosen', stored };
}

interface RecordedProfileDecision {
  recorded: string;
  active: ActiveSsoProfile;
  stored: StoredDestination | null;
  opts: ConnectDestinationOptions;
  label: string;
  example: string;
  /** Today's record branch: the recorded profile, loaded from the folder it resolves in. */
  fromRecord: () => Promise<ConnectProfileChoice>;
}

/** The profile of the running daemon of a profile (not the local folder's); `undefined` when none runs. */
async function runningDaemonProfile(): Promise<string | undefined> {
  try {
    const state = await readState();
    if (!state || state.mode === 'local' || !state.profile) return undefined;
    return (await isDaemonAlive(state)) ? state.profile : undefined;
  } catch (error) {
    logger.debug('[connect] running daemon not readable', ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
    return undefined;
  }
}

/** `, reports to <project>` for profile `name` (as {@link destinationOfProfile} takes it); '' when none or unreadable. */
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
 * The record branch when the recorded profile is not the SSO-backed active one. A daemon running on the active profile
 * keeps it with no question. `--yes`, no terminal, the setup reconnect or a stored destination keep the recorded
 * profile, with a note naming the active one. Otherwise one list asks: the active profile (preselected) or the running
 * daemon's profile, else the recorded one.
 */
async function chooseOverRecordedProfile(d: RecordedProfileDecision): Promise<ConnectProfileChoice> {
  const { recorded, active, stored, opts } = d;
  const running = await runningDaemonProfile();
  if (running === active.name) return { config: active.config, profileSource: 'active', stored };

  const note = (keptAtPrompt: boolean): RecordedProfileNote => ({ active: active.name, destinationStored: Boolean(stored), keptAtPrompt });
  if (stored || opts.yes || opts.keepRecordedProfile || isNonInteractiveEnvironment()) {
    return { ...(await d.fromRecord()), recordNote: note(false) };
  }

  const other = running ?? recorded;
  const labels = {
    [active.name]: `${sanitizeDisplayText(active.name)} — active profile${await reportsToSuffix(active.name, active.config)}`,
    [other]: `${sanitizeDisplayText(other)} — ${running ? 'running proxy' : 'last connect'}${await reportsToSuffix(other)}`,
  };
  const picked = await promptForProfile([active.name, other], d.example, {
    message: 'Which profile should connect use?',
    preselect: active.name,
    labels,
  });
  if (picked === active.name) return { config: active.config, profileSource: 'active', stored };
  if (picked === recorded) return { ...(await d.fromRecord()), recordNote: note(true) };
  const { config } = await resolveSsoProxyConfig(picked, d.label, d.example);
  return { config, profileSource: 'chosen', stored, recordNote: note(true) };
}

/**
 * The SSO profile `name` as the stored destination gives it, for a recorded profile that is gone: provider
 * `ai-run-sso`, the destination's environment as `baseUrl` and its login address as `codeMieUrl`.
 */
export function profileConfigOfRecord(name: string, stored: StoredDestination): LoadedProfileConfig {
  return { name, provider: SSO_PROVIDER, baseUrl: stored.environmentUrl, codeMieUrl: stored.loginUrl };
}

/**
 * What connect runs on: with a background connector the profile chosen for the destination (`chooseConnectProfile`,
 * which carries the stored destination); without one the profile as before (`--profile`, else the active one), and no
 * destination is chosen or saved.
 */
export async function resolveConnectProfile(
  background: boolean,
  opts: ConnectDestinationOptions
): Promise<ConnectProfileChoice | SsoProxyConfig> {
  return background
    ? chooseConnectProfile(opts)
    : resolveSsoProxyConfig(opts.profile, opts.clientLabel ?? DEFAULT_LABEL, opts.commandExample ?? DEFAULT_COMMAND);
}

/**
 * The destination of `config` by value: its analytics project, and the environment and verified owner of the login at
 * its login address (`codeMieUrl`, else `baseUrl`) — the login the hook and the daemon will find usable for it. The
 * project is the profile's global analytics project (`ConfigLoader.analyticsProjectOf`, the source every other reader
 * uses); a profile with no global analytics project takes the project the working folder resolves for it (the one
 * `config` holds), saved by value. A profile with no project anywhere stops. The verified credentials of
 * that login come with it, for the project access check.
 */
export async function destinationOfProfile(
  config: LoadedProfileConfig
): Promise<{ destination: DestinationValue; credentials: SSOAuth }> {
  const name = sanitizeDisplayText(config.name ?? 'default');
  const project = (await ConfigLoader.analyticsProjectOf(config.name))?.trim() || config.codeMieProject?.trim();
  if (!project) {
    throw new ConfigurationError(
      `Profile "${name}" has no CodeMie project, so background sessions have nowhere to be reported. Nothing was saved.\n` +
      renderHint({ reason: `Set a project for profile "${name}"`, command: 'codemie setup' })
    );
  }
  const loginUrl = (config.codeMieUrl || config.baseUrl || '').trim();
  const stored = loginUrl ? await resolveSSOAuthForUrl(loginUrl) : null;
  const credentials = stored ? await withVerifiedOwner(stored) : null;
  const owner = credentials ? resolveEmailFromCredentials(credentials) : '';
  if (!credentials?.apiUrl || !owner) {
    throw new ConfigurationError(
      `The login of profile "${name}" has no verified owner, so the background destination cannot be saved. Nothing was saved.\n` +
      // A profile with no login address has nothing to sign in to: setup sets the address first.
      (loginUrl
        ? renderHint({ reason: 'Sign in again', command: `codemie profile login --url ${sanitizeDisplayText(loginUrl)}` })
        : renderHint({ reason: `Set a CodeMie address for profile "${name}"`, command: 'codemie setup' }))
    );
  }
  return { destination: { project, environmentUrl: credentials.apiUrl, owner, loginUrl }, credentials };
}

function describeDestination(d: DestinationValue): string {
  let host = d.environmentUrl;
  try {
    host = new URL(d.environmentUrl).host;
  } catch {
    // shown as stored
  }
  return `project ${sanitizeDisplayText(d.project)} on ${sanitizeDisplayText(host)} (${sanitizeDisplayText(d.owner)})`;
}

const HELD_SENTENCE = "Open sessions' queued data is held up to 24 hours, then dropped.";

function withoutSavedAt(stored: StoredDestination): DestinationValue {
  const { project, environmentUrl, owner, loginUrl } = stored;
  return { project, environmentUrl, owner, loginUrl };
}

/** A Confirm / Decline list asking `message`; a closed prompt (Ctrl+C) counts as Decline. */
export async function confirmReplace(message: string): Promise<boolean> {
  try {
    const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
      {
        type: 'list',
        name: 'confirm',
        message,
        default: true,
        choices: [
          { name: 'Confirm', value: true },
          { name: 'Decline', value: false },
        ],
      },
    ]);
    return confirm === true;
  } catch (error) {
    if (error instanceof Error && (error.name === 'ExitPromptError' || error.name === 'AbortPromptError')) return false;
    throw error;
  }
}

/**
 * The destination connect saves for `choice`, confirmed before any side effect. With a destination stored and no
 * `--profile` it is the stored one (nothing printed). Replacing a different stored destination shows old and new and
 * asks; with `--yes` it prints one line. `null` when the change is declined: nothing may change then.
 */
export async function confirmConnectDestination(
  choice: ConnectProfileChoice,
  opts: ConnectDestinationOptions
): Promise<ConnectDestination | null> {
  const { config, profileSource, stored } = choice;
  if (stored && !opts.profile) {
    return { config, profileSource, destination: withoutSavedAt(stored), changed: false, replaced: false };
  }
  const { destination, credentials } = await destinationOfProfile(config);
  // A destination identical to the stored one, login address included, was checked when it was saved.
  const kept = stored !== null && sameDestination(stored, destination) && stored.loginUrl === destination.loginUrl;
  if (!kept) await checkProjectAccess(destination, credentials);
  if (!stored) return { config, profileSource, destination, changed: true, replaced: false };
  if (sameDestination(stored, destination)) {
    const changed = stored.loginUrl !== destination.loginUrl;
    return { config, profileSource, destination, changed, replaced: changed };
  }

  const old = withoutSavedAt(stored);
  const moved = !sameDestination(stored, { ...destination, project: stored.project });
  if (opts.yes) {
    console.log(chalk.yellow(
      `Background destination replaced: ${describeDestination(old)} → ${describeDestination(destination)}.` +
      (moved ? ` ${HELD_SENTENCE}` : '')
    ));
    return { config, profileSource, destination, changed: true, replaced: true };
  }
  if (isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      'Changing the background destination needs confirmation, but no interactive terminal is available. Nothing was changed.\n' +
      renderHint({ reason: 'Confirm it with --yes', command: `${opts.commandExample ?? DEFAULT_COMMAND} --profile ${opts.profile} --yes` })
    );
  }
  console.log(chalk.cyan('Background sessions are reported to another destination:'));
  console.log(`  Saved: ${describeDestination(old)}`);
  console.log(`  New:   ${describeDestination(destination)}`);
  if (moved) console.log(chalk.yellow(HELD_SENTENCE));
  if (!(await confirmReplace('Replace the background destination?'))) {
    console.log(chalk.yellow('The background destination was not changed.'));
    return null;
  }
  return { config, profileSource, destination, changed: true, replaced: true };
}

/** `chooseConnectProfile` then `confirmConnectDestination`: the profile, the destination and whether it changes. */
export async function resolveConnectDestination(opts: ConnectDestinationOptions): Promise<ConnectDestination | null> {
  return confirmConnectDestination(await chooseConnectProfile(opts), opts);
}

/**
 * The write of the stored destination for `connectTargets`, which calls it once a target was wired: the returned
 * function saves `connect.destination` the first time it is called, and only when it `changed` (nothing to save: it
 * does nothing — over the local folder the replacement wrote the record before any target was wired). A failed write is reported
 * as a failed `Background destination` result in `results` rather than thrown, so the other targets still report.
 */
export function destinationSaver(connect: ConnectDestination | null | undefined, results: TargetResult[]): () => Promise<void> {
  let saved = !connect?.changed;
  return async (): Promise<void> => {
    if (saved || !connect) return;
    saved = true;
    try {
      await writeStoredDestination(connect.destination);
    } catch (error) {
      results.push({ label: 'Background destination', ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** Internals reached by the unit tests only. */
export const __testing = { activeSsoProfile };
