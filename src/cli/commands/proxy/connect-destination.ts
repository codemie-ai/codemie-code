/**
 * How `codemie proxy connect` chooses, confirms and resolves the background destination it saves (its only writer):
 * the profile connect runs on and the destination by value. Nothing here writes; the caller saves the destination once
 * a target was wired, and only when `changed`.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import { ConfigLoader } from '@/utils/config.js';
import { ProviderRegistry } from '@/providers/index.js';
import { CodeMieSSO } from '@/providers/plugins/sso/sso.auth.js';
import { withVerifiedOwner } from '@/providers/core/credential-owner.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import { ConfigurationError } from '@/utils/errors.js';
import { renderHint } from '@/utils/hint.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { DEPRECATION_REMOVE_ON, deprecate, type DeprecationEntry } from '@/cli/deprecation.js';
import {
  readStoredDestination,
  sameDestination,
  storedDestinationPath,
  type StoredDestination,
} from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { readConnectionRecord } from './daemon-manager.js';

export type LoadedProfileConfig = Awaited<ReturnType<typeof ConfigLoader.load>>;

/** A destination as connect saves it (`savedAt` is set by the store). */
export type DestinationValue = Omit<StoredDestination, 'savedAt'>;

/** Where the profile connect runs on came from (the verbose `Using profile` line names it). */
export type ConnectProfileSource = 'explicit' | 'active' | 'record' | 'only' | 'chosen';

/** Registered in `proxy/index.ts`; `without` keeps the matcher off every real command line. */
export const CONNECT_YES_WITHOUT_PROFILE_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy connect --yes without --profile',
  replacement: 'codemie proxy connect --yes --profile <name>',
  removeOn: DEPRECATION_REMOVE_ON,
};

export interface ConnectDestinationOptions {
  profile?: string;
  yes: boolean;
  /** Client label and base command echoed in remediation messages. */
  clientLabel?: string;
  commandExample?: string;
}

export interface ConnectProfileChoice {
  config: LoadedProfileConfig;
  profileSource: ConnectProfileSource;
  /** The stored destination, when one is stored. */
  stored: StoredDestination | null;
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
const DEFAULT_COMMAND = 'codemie proxy connect';

async function listSsoProfileNames(): Promise<string[]> {
  const profiles = await ConfigLoader.listProfiles(process.cwd());
  return profiles
    .filter(({ profile }) => ProviderRegistry.getProvider(profile.provider ?? '')?.authType === 'sso')
    .map(({ name }) => name);
}

/**
 * Resolve an SSO-backed CodeMie profile for the proxy: `profileName`, else the active profile. `commandExample` is the
 * base command echoed back in remediation messages (e.g. `codemie proxy connect --claude-desktop`).
 */
export async function resolveSsoProxyConfig(
  profileName: string | undefined,
  clientLabel: string,
  commandExample: string
): Promise<{ config: LoadedProfileConfig; profileSource: 'explicit' | 'active' }> {
  if (profileName) {
    const explicitConfig = await ConfigLoader.load(process.cwd(), { name: profileName });
    const explicitProvider = ProviderRegistry.getProvider(explicitConfig.provider ?? '');

    if (explicitProvider?.authType !== 'sso') {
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

    return { config: explicitConfig, profileSource: 'explicit' };
  }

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

/** The SSO-backed profile picked from a list (the active one preselected); throws when no prompt can be shown. */
async function promptForProfile(names: string[], commandExample: string): Promise<string> {
  if (isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      `Several SSO-backed profiles can report background analytics: ${names.join(', ')}.\n` +
      renderHint({ reason: 'Choose one', command: `${commandExample} --profile <name>` })
    );
  }
  const active = await ConfigLoader.getActiveProfileName(process.cwd()).catch(() => null);
  const { profile } = await inquirer.prompt<{ profile: string }>([
    {
      type: 'list',
      name: 'profile',
      message: 'Which profile should background sessions be reported with?',
      default: active && names.includes(active) ? active : names[0],
      choices: names.map((name) => ({ name, value: name })),
    },
  ]);
  return profile;
}

/**
 * The profile connect runs on (spec "Choosing it"), before any side effect. An unreadable stored destination refuses
 * here, naming the file. `--profile` wins; else the connection record's profile; else, with a destination stored, the
 * active profile (the destination stays the stored one); else `--yes` takes the active profile with the deprecation
 * notice; else the only SSO-backed profile, or the one picked from a list.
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
  const record = await readConnectionRecord();
  if (record?.profile) {
    const { config } = await resolveSsoProxyConfig(record.profile, label, example);
    return { config, profileSource: 'record', stored };
  }
  if (stored) {
    return { ...(await resolveSsoProxyConfig(undefined, label, example)), stored };
  }
  if (opts.yes) {
    deprecate(CONNECT_YES_WITHOUT_PROFILE_DEPRECATION);
    return { ...(await resolveSsoProxyConfig(undefined, label, example)), stored };
  }
  const names = await listSsoProfileNames();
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

/**
 * The destination of `config` by value: its analytics project, and the environment and verified owner of the login at
 * its login address (`codeMieUrl`, else `baseUrl`) — the login the hook and the daemon will find usable for it.
 */
export async function destinationOfProfile(config: LoadedProfileConfig): Promise<DestinationValue> {
  const name = sanitizeDisplayText(config.name ?? 'default');
  const project = config.codeMieProject?.trim();
  if (!project) {
    throw new ConfigurationError(
      `Profile "${name}" has no CodeMie project, so background sessions have nowhere to be reported. Nothing was saved.\n` +
      renderHint({ reason: `Set a project for profile "${name}"`, command: 'codemie setup' })
    );
  }
  const loginUrl = (config.codeMieUrl || config.baseUrl || '').trim();
  const stored = loginUrl ? await new CodeMieSSO().getStoredCredentials(loginUrl) : null;
  const credentials = stored ? await withVerifiedOwner(stored) : null;
  const owner = credentials ? resolveEmailFromCredentials(credentials) : '';
  if (!credentials?.apiUrl || !owner) {
    throw new ConfigurationError(
      `The login of profile "${name}" has no verified owner, so the background destination cannot be saved. Nothing was saved.\n` +
      renderHint({ reason: 'Sign in again', command: `codemie profile login --url ${loginUrl}` })
    );
  }
  return { project, environmentUrl: credentials.apiUrl, owner, loginUrl };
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

/** A Confirm / Decline list; a closed prompt (Ctrl+C) counts as Decline. */
async function confirmReplace(): Promise<boolean> {
  try {
    const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
      {
        type: 'list',
        name: 'confirm',
        message: 'Replace the background destination?',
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
  const destination = await destinationOfProfile(config);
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
  if (!(await confirmReplace())) {
    console.log(chalk.yellow('The background destination was not changed.'));
    return null;
  }
  return { config, profileSource, destination, changed: true, replaced: true };
}

/** `chooseConnectProfile` then `confirmConnectDestination`: the profile, the destination and whether it changes. */
export async function resolveConnectDestination(opts: ConnectDestinationOptions): Promise<ConnectDestination | null> {
  return confirmConnectDestination(await chooseConnectProfile(opts), opts);
}
