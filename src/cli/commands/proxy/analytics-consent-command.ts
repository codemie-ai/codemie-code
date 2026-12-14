/**
 * `codemie proxy analytics consent grant|revoke|list` (and the deprecated `connect-folder` / `disconnect-folder`):
 * one consent answer per project + environment + login owner, for the background destination's project, valid in every
 * folder (Claude Code only). A revoke still removes the old `work-consent.json` entries it removed before.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { ConfigurationError } from '@/utils/errors.js';
import { resolveProjectRoot } from '@/utils/project-root.js';
import { renderHint } from '@/utils/hint.js';
import { canonicalizePath } from '@/agents/core/project-allowlist.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { consentStorePath, disconnectAllFolders, disconnectFolder, listConsents } from '@/agents/core/evidence/consent-store.js';
import { listAnswers, projectConsentPath, writeAnswer, type AnswerKey } from '@/agents/core/evidence/project-consent.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { backgroundDestination, type AnalyticsDestination } from '../shared/analytics-collection/destination.js';
import { readStoredDestination } from '../shared/analytics-collection/stored-destination.js';
import { readConnectionRecord, readState } from './daemon-manager.js';
import { printPlainNotice } from './session-analytics-notice.js';
import { CONSENT_GRANT_COMMAND, refuseConsent } from './connect-consent.js';
import { DEPRECATION_REMOVE_ON, deprecatedCommand } from '../../deprecation.js';
import {
  RESEND_COMMAND,
  localFolderSentence,
  reportEffectiveState,
  resolveAnalyticsConnector,
  withConnectorOptions,
  withErrorHandling,
  type ConnectorOptions,
} from './analytics-targets.js';

/** The bare connect command a hint names: it saves the background destination. */
const CONNECT_COMMAND = 'codemie proxy connect';
/** The bare start command a hint names: with `--profile` it records that profile in proxy-connection.json. */
const START_COMMAND = 'codemie proxy start';

/** The folder-management actions apply to Claude Code only; the Copilot connectors have no work consent. */
export function assertClaudeOnly(opts: ConnectorOptions): void {
  if (resolveAnalyticsConnector(opts) !== CLAUDE_CODE_OTLP_AGENT_NAME) {
    throw new ConfigurationError('Work-consent folders are only available for Claude Code analytics.');
  }
}

export interface Identity {
  api_identity: string;
  owner_hash: string;
}

/**
 * The signed-in owner and backend a consent is tied to, as the stamp keys them; with a `destination`, the login usable
 * for it. With the proxy stopped and no stored destination, the login of the recorded profile (the one the next start
 * uses). Throws a `ConfigurationError` when there is none — naming the recorded profile when that is the one without a
 * login — and when the login found is not the `destination`'s (it changed between the two lookups), so a consent key or
 * a resend scope never mixes two selections.
 */
export async function requireIdentity(destination?: AnalyticsDestination | null): Promise<Identity> {
  const identity = await currentEvidenceIdentity(destination, { recordedProfile: true });
  if (!identity) throw new ConfigurationError(await noLoginMessage());
  if (destination && !boundTo(identity, destination)) {
    throw new ConfigurationError('The background destination changed while this command ran. Nothing was changed: run it again.');
  }
  return identity;
}

/**
 * Whether `identity` is the login of `destination`: same owner, required, and same environment when the destination
 * names one (one without is named by the daemon's sync API URL, as resend does). Every destination names its owner
 * when a login is found (`proxy connect` saves none without one, and the recorded-profile one takes the owner the
 * identity is keyed by), so one that names none cannot be confirmed as this account's and is refused.
 */
function boundTo(identity: Identity, destination: AnalyticsDestination): boolean {
  const environment = destination.environmentUrl.trim();
  const owner = destination.owner.trim();
  if (!owner) return false;
  try {
    if (environment && apiIdentity(environment) !== identity.api_identity) return false;
    return ownerHash(owner) === identity.owner_hash;
  } catch {
    return false;
  }
}

/**
 * The refusal when no login is found. With the proxy stopped and no stored destination the login looked up is the one
 * of the profile proxy-connection.json records, which need not be the profile the last bare `proxy start` ran on: the
 * message names that profile and the two commands that make the profile the user works with the one these commands use,
 * also after a later `proxy stop`: `proxy start --profile` (it records that profile in proxy-connection.json) and
 * `proxy connect --profile` (it saves that profile's destination).
 */
async function noLoginMessage(): Promise<string> {
  const signIn = 'Sign in to CodeMie first (codemie profile login): the consent is tied to your account and backend.';
  try {
    if ((await readStoredDestination()).kind !== 'none' || (await readState())) return signIn;
    const record = await readConnectionRecord();
    if (!record) return signIn;
    return (
      `No CodeMie login was found for profile "${sanitizeDisplayText(record.profile)}", the profile proxy-connection.json records: ` +
      'with the proxy stopped and no saved background destination, consent and resend use its account. Nothing was changed.\n' +
      renderHint({ reason: 'To use the profile you work with, start the proxy on it', command: `${START_COMMAND} --profile <name>` }) + '\n' +
      renderHint({ reason: 'Or save its destination', command: `${CONNECT_COMMAND} --profile <name>` })
    );
  } catch {
    return signIn;
  }
}

type GrantOptions = ConnectorOptions & { project?: string; yes?: boolean; all?: boolean };

/** A path or `--all` given to `grant` / `revoke`: the answer covers the whole project, in every folder. */
export const CONSENT_FORM_NOTICE =
  'Consent is now one answer for the whole project, in every folder: the path or --all part of this command only selects which old folder agreements a revoke removes.';

/** What a consent command answers for: the background destination's project, on the signed-in owner and environment. */
interface ConsentTarget {
  key: AnswerKey;
  project: string;
}

/**
 * The answer key of the consent commands: the project of the background destination (the stored one, else — on a home
 * with a connection record and none stored — the recorded profile's), with the signed-in owner and environment. None
 * refuses, naming the command that saves a destination.
 */
async function consentTarget(): Promise<ConsentTarget> {
  const destination = await backgroundDestination();
  const project = destination?.project.trim();
  if (!destination || !project) {
    throw new ConfigurationError(
      'No background destination is saved, so there is no project to answer for. Nothing was changed.\n' +
      renderHint({ reason: 'Save one', command: CONNECT_COMMAND })
    );
  }
  return { key: { ...(await requireIdentity(destination)), project }, project };
}

/** The confirmation every grant needs unless `--yes`; false when the user declined (nothing changed). */
async function confirmGrant(opts: { yes?: boolean }, message: string, refusal: string): Promise<boolean> {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) throw new ConfigurationError(refusal);
  const { ok } = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message, default: false }]);
  if (!ok) console.log(chalk.dim('Nothing changed.'));
  return ok;
}

const sameProject = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * `consent grant [path] [--all] [--project <name>]`: a yes for the whole chosen project. A path or `--all` is kept with
 * that meaning (a plain notice says so); `--project` naming another project records nothing. `work-consent.json` is
 * not written.
 */
async function grantConsent(path: string | undefined, opts: GrantOptions): Promise<void> {
  await withErrorHandling(async () => {
    const noProjectDestination = await localFolderSentence();
    assertClaudeOnly(opts);
    if (opts.all && (path !== undefined || opts.project !== undefined)) {
      throw new ConfigurationError('--all authorizes every repository: do not combine it with a path or --project.');
    }
    if (noProjectDestination) throw new ConfigurationError(`${noProjectDestination} There is no project to answer for. Nothing was changed.`);
    const { key, project } = await consentTarget();
    if (opts.project !== undefined && !sameProject(opts.project, project)) {
      throw new ConfigurationError(
        `Consent is recorded for the project background sessions are reported to: ${project}. Nothing was recorded for ${opts.project}.\n` +
        renderHint({ reason: 'To report to another project', command: `${CONNECT_COMMAND} --profile <name>` })
      );
    }
    if (path !== undefined || opts.all) printPlainNotice(CONSENT_FORM_NOTICE);
    console.log(`Project: ${project}`);
    console.log('This covers every folder: one answer per project, environment and account.');
    console.log(chalk.yellow('Conversation content (prompts, tool input and output, transcripts) of Claude Code sessions of this project that are billed to a personal subscription becomes visible to the project admins.'));
    if (!(await confirmGrant(opts, 'Send analytics from personal Claude subscriptions for this project?', 'Confirmation required: re-run with --yes to record the consent.'))) return;
    await writeAnswer(key, 'yes');
    console.log(chalk.green(`✓ Consent recorded for project ${project}.`));
    console.log(chalk.dim(`Sessions already held for lack of consent: ${RESEND_COMMAND}`));
    console.log(chalk.dim('Consenting does not turn collection on and does not change what is collected; it only authorizes sending analytics from personal Claude subscriptions.'));
    await reportEffectiveState(CLAUDE_CODE_OTLP_AGENT_NAME, resolveProjectRoot());
  });
}

/**
 * `consent revoke [path] [--all]`: removes the `work-consent.json` entries it removed before (the folder's, or the
 * all-folders one for `--all`), then stores a "no" for the whole chosen project. The removal runs first and on its own:
 * it needs only the signed-in account, so it also happens with no background destination (then no "no" is stored, and
 * the command says so) and when the answer cannot be written. A path or `--all` prints the plain notice. The "no" is
 * applied before the command returns (`refuseConsent`); a held session that could not be stopped fails the command,
 * which then prints no closing line. A running daemon that cannot enforce the "no" is killed before it is stored and
 * started again from its state afterwards. With the local folder as the background destination it only says so: no
 * login is read and nothing is removed or stored.
 */
async function revokeConsent(path: string | undefined, opts: ConnectorOptions & { all?: boolean }): Promise<void> {
  await withErrorHandling(async () => {
    const noProjectDestination = await localFolderSentence();
    assertClaudeOnly(opts);
    if (opts.all && path !== undefined) {
      throw new ConfigurationError('--all withdraws the all-repositories authorization: do not combine it with a path.');
    }
    if (noProjectDestination) {
      console.log(chalk.yellow(`${noProjectDestination} No "no" was stored for a project. Nothing was changed.`));
      return;
    }
    const canonical = opts.all ? undefined : await canonicalizePath(path ?? resolveProjectRoot());
    const destination = await backgroundDestination();
    const scope = await requireIdentity(destination);
    if (path !== undefined || opts.all) printPlainNotice(CONSENT_FORM_NOTICE);
    const removed = canonical === undefined ? await disconnectAllFolders(scope) : await disconnectFolder(scope, canonical);
    if (removed > 0) {
      console.log(chalk.dim(canonical === undefined ? 'The old all-repositories authorization was removed.' : `The old folder authorization of ${canonical} was removed.`));
    }
    const project = destination?.project.trim();
    if (!project) {
      console.log(chalk.yellow('No background destination is saved, so no "no" was stored for a project.'));
      console.log(renderHint({ reason: 'Save one, then withdraw the consent for its project', command: CONNECT_COMMAND }));
      return;
    }
    if (!(await refuseConsent({ ...scope, project }))) {
      process.exitCode = 1;
      return;
    }
    console.log(chalk.green(`✓ Consent withdrawn for project ${project}: analytics from personal Claude subscriptions are not reported for it. Sessions that rely on the consent stop publishing, including queued data.`));
    console.log(chalk.dim(`To send them again: ${CONSENT_GRANT_COMMAND}`));
  });
}

const formatSince = (at: number | undefined): string =>
  typeof at === 'number' ? ` (since ${new Date(at).toISOString().slice(0, 10)})` : '';

/**
 * `consent list`: the answers of the signed-in owner and environment, then the old `work-consent.json` entries. An old
 * all-folders entry is marked in effect only while the chosen project has no answer (the only time it is read for it).
 * With the local folder as the background destination it only says so: no login is read.
 */
async function listConsentAnswers(): Promise<void> {
  await withErrorHandling(async () => {
    const noProjectDestination = await localFolderSentence();
    if (noProjectDestination) {
      console.log(chalk.yellow(`${noProjectDestination} There is no consent answer to list.`));
      return;
    }
    const destination = await backgroundDestination();
    const identity = await requireIdentity(destination);
    const [answers, listed] = await Promise.all([listAnswers(identity), listConsents(identity)]);
    if (answers === 'unreadable') {
      throw new ConfigurationError(`The project consent record cannot be read: ${projectConsentPath()}. Fix or delete it, then retry.`);
    }
    if (listed.kind !== 'ok') {
      throw new ConfigurationError(`The work-consent store cannot be read: ${consentStorePath()}. Fix or delete it, then retry.`);
    }
    if (answers.length === 0 && listed.entries.length === 0) {
      console.log(chalk.dim('No consent answers are recorded.'));
      return;
    }
    const chosen = destination?.project.trim();
    for (const a of answers) {
      console.log(`project ${a.project}  ${a.answer}  ${a.api_identity}${formatSince(a.answered_at)}`);
    }
    if (listed.entries.length === 0) return;
    const chosenAnswered = !chosen || answers.some((a) => sameProject(a.project, chosen));
    console.log(chalk.dim('Older folder agreements (work-consent.json):'));
    for (const e of listed.entries) {
      const since = formatSince(e.connected_at);
      if (e.all_folders) {
        const effect = chosenAnswered ? '' : `  in effect for project ${chosen} until it is answered`;
        console.log(`${ALL_FOLDERS_LABEL}  ${e.api_identity}${since}${effect}`);
      } else {
        console.log(`${e.folder}  project ${e.project}  ${e.api_identity}${since}`);
      }
    }
  });
}

const ALL_FOLDERS_LABEL = 'any repository';

const CONNECT_FOLDER_DEPRECATION = {
  kind: 'deprecated',
  old: 'codemie proxy analytics connect-folder',
  replacement: 'codemie proxy analytics consent grant',
  removeOn: DEPRECATION_REMOVE_ON
} as const;
const DISCONNECT_FOLDER_DEPRECATION = {
  kind: 'deprecated',
  old: 'codemie proxy analytics disconnect-folder',
  replacement: 'codemie proxy analytics consent revoke',
  removeOn: DEPRECATION_REMOVE_ON
} as const;

function addGrantOptions(command: Command): Command {
  return withConnectorOptions(command)
    .option('--project <name>', 'CodeMie project; must be the project background sessions are reported to')
    .option('--yes', 'Skip the confirmation prompt');
}

/** Adds `consent grant|revoke|list` and the hidden deprecated folder aliases to `proxy analytics`. */
export function addConsentCommands(analytics: Command): void {
  const consent = new Command('consent').description('Manage consent for analytics from personal Claude subscriptions, per project (Claude Code only)');
  addGrantOptions(
    consent.command('grant [path]').description('Send analytics from personal Claude subscriptions for the chosen project, in every folder; Claude Code only')
  )
    .option('--all', 'Kept for compatibility: the consent covers the whole project in every folder')
    .action((path: string | undefined, opts: GrantOptions) => grantConsent(path, opts));
  withConnectorOptions(
    consent.command('revoke [path]').description('Withdraw the consent for the chosen project (also removes the old folder agreement of the path, default: the current project root)')
  )
    .option('--all', 'Also remove the old all-repositories agreement instead of a folder\'s')
    .action((path: string | undefined, opts: ConnectorOptions & { all?: boolean }) => revokeConsent(path, opts));
  consent.command('list').description('List the consent answers (and older folder agreements) of the signed-in account').action(() => listConsentAnswers());
  analytics.addCommand(consent);

  analytics.addCommand(
    addGrantOptions(deprecatedCommand(CONNECT_FOLDER_DEPRECATION, 'connect-folder').argument('[path]')).action(
      (path: string | undefined, opts: ConnectorOptions & { project?: string; yes?: boolean }) => grantConsent(path, opts)
    )
  );
  analytics.addCommand(
    withConnectorOptions(deprecatedCommand(DISCONNECT_FOLDER_DEPRECATION, 'disconnect-folder').argument('[path]')).action(
      (path: string | undefined, opts: ConnectorOptions) => revokeConsent(path, opts)
    )
  );
}
