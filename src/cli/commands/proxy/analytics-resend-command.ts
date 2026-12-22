/**
 * `codemie proxy analytics resend`: releases spooled sessions held locally once what held them is resolved, so the
 * proxy sends their queued data on its next pass. Today: sessions held for lack of work consent (Claude Code). It shows
 * the stored destination and the sessions it would release, asks, and releases only the sessions it showed.
 */

import type { Command } from 'commander';
import chalk from 'chalk';
import { renderHint } from '@/utils/hint.js';
import { releaseHeldSessions, type HoldReleaseResult } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/hold-release.js';
import { assertClaudeOnly, requireIdentity, type Identity } from './analytics-consent-command.js';
import { localFolderSentence, withConnectorOptions, withErrorHandling, type ConnectorOptions } from './analytics-targets.js';
import { isDaemonAlive, readState } from './daemon-manager.js';
import { backgroundDestination, spoolSegment, type AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readStoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { DEPRECATION_REMOVE_ON, registerDeprecation, type DeprecationEntry } from '@/cli/deprecation.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { confirmAction } from './confirm-action.js';

/**
 * `resend` run without a terminal and without `--yes` still releases, with this notice, while this entry is registered.
 * There is no run-time date check: the release gate (`findPastDue`) fails a build that still registers the entry after its removal date, which forces the removal in code.
 */
export const RESEND_UNATTENDED_DEPRECATION: DeprecationEntry = {
  kind: 'deprecated',
  old: 'codemie proxy analytics resend without --yes in a non-interactive run',
  replacement: 'codemie proxy analytics resend --yes',
  removeOn: DEPRECATION_REMOVE_ON,
};
// `resend` stays; only its unattended use without `--yes` is deprecated, so no `deprecatedOption` stub registers it.
registerDeprecation(RESEND_UNATTENDED_DEPRECATION);

interface ResendOptions extends ConnectorOptions {
  yes?: boolean;
}

/** Why a session is still held, by `<reason>:<detail>` of its releaser. A releaser for a new hold reason adds its texts here. */
const KEPT_TEXT: Record<string, string> = {
  'work_consent_required:no_consent': 'no consent covers its project',
  'work_consent_required:not_eligible': 'it cannot carry a consent (recorded without a funding claim or a project, or under another account)',
};

const OUTCOME_TEXT: Record<'stopped' | 'busy' | 'unavailable', string> = {
  stopped: 'its publication was stopped for good',
  busy: 'the proxy was sending it; run the command again',
  unavailable: 'its local state could not be read; run the command again',
};

function notReleasedText(r: HoldReleaseResult): string {
  if (r.outcome === 'kept') return KEPT_TEXT[`${r.reason}:${r.detail ?? ''}`] ?? `still held (${r.reason.replace(/_/g, ' ')})`;
  return OUTCOME_TEXT[r.outcome as keyof typeof OUTCOME_TEXT];
}

const sessions = (n: number): string => `${n} held session${n === 1 ? '' : 's'}`;

async function proxyRunning(): Promise<boolean> {
  const state = await readState();
  return !!state && (await isDaemonAlive(state));
}

/** Prints the run's summary; returns how many sessions were released. */
function printResults(results: HoldReleaseResult[]): number {
  const released = results.filter((r) => r.outcome === 'released').length;
  if (released > 0) {
    console.log(chalk.green(`✓ Released ${sessions(released)}. The proxy sends their data on its next pass.`));
  }
  for (const r of results) {
    if (r.outcome !== 'released') console.log(chalk.yellow(`  Not released: ${r.sessionId}: ${notReleasedText(r)}`));
  }
  if (results.some((r) => r.reason === 'work_consent_required' && r.detail === 'no_consent')) {
    console.log(renderHint({ reason: 'grant the consent for the project first, then run this again', command: 'codemie proxy analytics consent grant' }));
  }
  return released;
}

/**
 * The destination segment of `destination` (the background one: the stored one first): its owner on its environment,
 * else on the daemon's sync API URL. None when either is unknown: then only the spool root is walked.
 */
async function signedInSegment(destination: AnalyticsDestination | null): Promise<string | undefined> {
  const environmentUrl = destination?.environmentUrl?.trim() || (await readState())?.syncApiUrl?.trim();
  const owner = destination?.owner;
  return environmentUrl && owner ? spoolSegment({ environmentUrl, owner }) : undefined;
}

/**
 * The account and spool scope of one resend, resolved from a single background destination so the identity and the
 * segment never come from two different selections (`requireIdentity` refuses a login that is not the destination's).
 */
async function resendTarget(): Promise<{ identity: Identity; segment: string | undefined }> {
  const destination = await backgroundDestination();
  const identity = await requireIdentity(destination);
  return { identity, segment: await signedInSegment(destination) };
}

const sameTarget = (a: Awaited<ReturnType<typeof resendTarget>>, b: Awaited<ReturnType<typeof resendTarget>>): boolean =>
  a.segment === b.segment && a.identity.api_identity === b.identity.api_identity && a.identity.owner_hash === b.identity.owner_hash;

/** The header: the environment and owner of the stored destination only (never the background lookup's fallback). */
async function destinationHeader(): Promise<string[]> {
  const read = await readStoredDestination();
  if (read.kind === 'stored') {
    const { environmentUrl, owner } = read.value;
    return [chalk.cyan(`Background destination: ${sanitizeDisplayText(environmentUrl)} as ${sanitizeDisplayText(owner)}`)];
  }
  const what = read.kind === 'none' ? 'No background destination is stored.' : 'The background destination record is unreadable.';
  return [chalk.yellow(what), renderHint({ reason: 'choose one', command: 'codemie proxy connect' })];
}

/**
 * One verdict per session id: a session held in the spool root and in the signed-in segment is answered once per
 * place, but it is one session (one evidence record). A `released` verdict wins, else the first one is kept.
 */
function onePerSession(results: HoldReleaseResult[]): HoldReleaseResult[] {
  const byId = new Map<string, HoldReleaseResult>();
  for (const r of results) {
    const seen = byId.get(r.sessionId);
    if (!seen || (seen.outcome !== 'released' && r.outcome === 'released')) byId.set(r.sessionId, r);
  }
  return [...byId.values()];
}

const sessionLine = (r: HoldReleaseResult): string =>
  `  ${sanitizeDisplayText(r.sessionId)}: project ${r.project ? sanitizeDisplayText(r.project) : 'unknown'}, ${r.folder ? sanitizeDisplayText(r.folder) : 'unknown folder'}`;

async function resendHeld(opts: ResendOptions): Promise<void> {
  await withErrorHandling(async () => {
    const noProjectDestination = await localFolderSentence();
    assertClaudeOnly(opts);
    if (noProjectDestination) {
      console.log(chalk.yellow(`${noProjectDestination} Nothing was released.`));
      return;
    }
    const target = await resendTarget();
    const { identity, segment } = target;
    const scope = segment ? { segment } : {};
    const checked = onePerSession(await releaseHeldSessions(identity, { ...scope, dryRun: true }));
    if (checked.length === 0) {
      console.log(chalk.dim('Nothing to resend: no session is held for a reason this command can resolve.'));
      return;
    }
    const releasable = checked.filter((r) => r.outcome === 'released');
    if (releasable.length === 0) {
      printResults(checked);
      return;
    }
    const show = [
      ...(await destinationHeader()),
      `${releasable.length === 1 ? 'This held session is' : 'These held sessions are'} released and sent on the proxy's next pass:`,
      ...releasable.map(sessionLine),
    ];
    if (!(await confirmAction({ show, question: `Release ${sessions(releasable.length)}?`, yes: !!opts.yes, unattended: RESEND_UNATTENDED_DEPRECATION }))) {
      console.log(chalk.yellow('Nothing was released.'));
      return;
    }
    // The answer was given for the account and destination shown; a change while the prompt was open releases nothing.
    if (!sameTarget(target, await resendTarget())) {
      console.log(chalk.yellow('The background destination changed while you answered. Nothing was released: run the command again.'));
      return;
    }
    const results = onePerSession(await releaseHeldSessions(identity, { ...scope, sessionIds: releasable.map((r) => r.sessionId) }));
    const shown = new Set(releasable.map((r) => r.sessionId));
    const notShown = checked.filter((r) => !shown.has(r.sessionId));
    if (printResults([...results, ...notShown]) > 0 && !(await proxyRunning())) {
      console.log(renderHint({ reason: 'the proxy is not running, so nothing is sent yet', command: 'codemie proxy start' }));
    }
  });
}

/** Adds `resend` to `proxy analytics`. Flags (e.g. --reason, --session) map onto `HoldReleaseOptions` as they are added. */
export function addResendCommand(analytics: Command): void {
  withConnectorOptions(
    analytics
      .command('resend')
      .description('Send data held locally once what held it is resolved (currently: Claude Code sessions held for lack of work consent)')
      .option('--yes', 'Release the sessions shown without asking')
  ).action((opts: ResendOptions) => resendHeld(opts));
}
