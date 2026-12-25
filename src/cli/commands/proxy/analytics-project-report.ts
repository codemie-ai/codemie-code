/**
 * What `proxy start|connect|restart|status`, `proxy analytics status` and `doctor` report about the background
 * destination: the stored one by value (`proxy connect` saves it; the profile is the daemon's upstream only), else the
 * proxy profile's analytics project with the note that the destination is not saved yet, else that `proxy connect` has
 * to choose one. Then what waits: sessions held because no login is usable for the stored destination, the project's
 * consent answer and the governed sessions waiting for one, and a running daemon from an older CLI (which does not know
 * a stored "no"). The held session counts are the counts of the per-session lines (`projectSessionLines`) by state.
 * Nothing while no analytics connector is connected. Reporting only.
 */
import chalk from 'chalk';
import { ConfigLoader } from '@/utils/config.js';
import { logger } from '@/utils/logger.js';
import { renderHint } from '@/utils/hint.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { listConsents } from '@/agents/core/evidence/consent-store.js';
import { answerKeyOf, projectConsentPath, readAnswer } from '@/agents/core/evidence/project-consent.js';
import { resolveHookCredentials } from '@/agents/core/hook-credentials.js';
import { rawProjectHeader } from '@/utils/header-value.js';
import { ConfigurationError } from '@/utils/errors.js';
import { countUnresolvedStarts } from '@/agents/core/evidence/unresolved-start.js';
import {
  readStoredDestination,
  storedDestinationPath,
  type StoredDestination,
} from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { coldStartTarget } from './cold-start-target.js';
import { hasActiveAnalyticsConnector } from './analytics-connectors.js';
import { isOlderDaemon, readConnectionRecord, readDaemonStatus } from './daemon-manager.js';
import { CONSENT_GRANT_COMMAND } from './connect-consent.js';
import { RESEND_COMMAND } from './analytics-targets.js';
import { effectiveHeldRetentionMs, projectSessionLines } from './session-lines.js';
import { loginRemedy, ownerHoldMessage, ownerLoginGoneMessage, ownerSignInReason, sessionCountsByState, type SessionReport, type SessionStateId } from './session-state.js';
import type { ProxyDoctorSection } from './doctor/compose.js';
import type { Sections } from './doctor/sections.js';

const CONNECT_COMMAND = 'codemie proxy connect';
const SESSIONS_COMMAND = 'codemie proxy analytics status';

/** One finding of the report: `warn` for anything the user may want to act on, with the command that does it. */
export interface AnalyticsProjectFinding {
  level: 'ok' | 'warn';
  message: string;
  /** What the command does and the command itself. */
  fix?: { reason: string; command: string };
}

type Identity = { owner_hash: string; api_identity: string };

/**
 * The number of listed sessions in one state (with `owner`, only those whose line names that account; with `reason`,
 * only those with that reason), or `undefined` when the session lines could not be read (never 0 for a failed read);
 * the lines are read once, on first use.
 */
type HeldCount = (state: SessionStateId, owner?: string, reason?: string) => Promise<number | undefined>;

function heldCounter(): HeldCount {
  let report: Promise<SessionReport> | undefined;
  return async (state, owner, reason) => {
    report ??= projectSessionLines();
    const { lines, failed } = await report;
    if (failed) return undefined;
    const matching = lines.filter((line) => (owner === undefined || line.owner === owner) && (reason === undefined || line.reason === reason));
    return sessionCountsByState(matching)[state] ?? 0;
  };
}

/**
 * The findings about the background destination. `opts.profile` (the profile `proxy start|restart|connect` just used)
 * names the profile only while no destination is stored; a stored destination is reported whatever profile is passed.
 * Empty with no analytics connector connected (no session is attributed, so nothing to report
 * and no credentials read) or on failure. Never throws.
 */
export async function analyticsProjectFindings(opts: { profile?: string } = {}): Promise<AnalyticsProjectFinding[]> {
  try {
    if (!(await hasActiveAnalyticsConnector())) return [];
    const stored = await readStoredDestination();
    const record = await readConnectionRecord();
    const held = heldCounter();
    let findings: AnalyticsProjectFinding[];
    if (stored.kind === 'unreadable') {
      findings = [await unreadableFinding(held)];
    } else if (stored.kind === 'stored') {
      findings = await storedFindings(stored.value, held);
    } else if (record || opts.profile) {
      findings = await recordFindings(opts.profile, held);
    } else {
      findings = [await noDestinationFinding(held)];
    }
    const older = await olderDaemonFinding();
    return older ? [...findings, older] : findings;
  } catch (error) {
    logger.debug(`[analytics-project] report unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** The held count of a finding; a count that could not be read is said, never left out as if nothing were held. */
function heldCount(n: number | undefined): string {
  if (n === undefined) return ' (held sessions could not be counted)';
  return n > 0 ? ` (${n} session(s) held)` : '';
}

/** The stored destination cannot be read: named by its file, never replaced by a fallback project. */
async function unreadableFinding(held: HeldCount): Promise<AnalyticsProjectFinding> {
  return {
    level: 'warn',
    message: `Background destination cannot be read (${storedDestinationPath()}); background sessions are held until it is saved again${heldCount(await held('waiting_login'))}`,
    fix: { reason: 'save the destination again', command: CONNECT_COMMAND },
  };
}

/** Neither a stored destination nor a connection record: background hooks hold their batches until connect runs. */
async function noDestinationFinding(held: HeldCount): Promise<AnalyticsProjectFinding> {
  return {
    level: 'warn',
    message: `No background destination — run ${CONNECT_COMMAND} to choose one; background sessions are held until then${heldCount(await held('waiting_login'))}`,
  };
}

/** The stored destination by value, a login not usable for it, then its consent. */
async function storedFindings(stored: StoredDestination, held: HeldCount): Promise<AnalyticsProjectFinding[]> {
  const findings: AnalyticsProjectFinding[] = [
    { level: 'ok', message: `Analytics project: ${stored.project} (environment ${stored.environmentUrl})` },
  ];
  // The hook's own login lookup for a stored destination (`usableLoginFor` on the stored login address).
  if (!(await resolveHookCredentials())) {
    // The owner comes from a file too: named only when it is a non-blank string, with its control characters stripped.
    const owner = typeof stored.owner === 'string' && stored.owner.trim() ? sanitizeDisplayText(stored.owner) : undefined;
    const retentionMs = owner === undefined ? undefined : await effectiveHeldRetentionMs();
    const why = owner
      ? ownerHoldMessage(owner, stored.environmentUrl, retentionMs)
      : `no login for environment ${stored.environmentUrl} is signed in as the destination's owner`;
    // Named for the owner, the count is of the waiting sessions whose line names that owner (held for the stored
    // destination or with no destination); a waiting line that records no account is counted apart. A batch held under
    // the owner's own login is not waiting here (no login is signed in, so its login is gone): it is reported apart.
    const ownerCount = owner === undefined ? undefined : await held('waiting_login', owner);
    const message = `Background sessions are held${heldCount(owner === undefined ? await held('waiting_login') : ownerCount)}: ${why}`;
    // The login address comes from a file: rendered as is by every surface, so its control characters are stripped here.
    // It is quoted as one shell word so a copied command never splits; one this platform's shell would change is named in prose.
    const signIn = loginRemedy(sanitizeDisplayText(stored.loginUrl));
    const reason = owner ? ownerSignInReason(owner) : "sign in as the destination's owner";
    findings.push(
      'command' in signIn
        ? { level: 'warn', message, fix: { reason, command: signIn.command } }
        : { level: 'warn', message: `${message} — ${signIn.action}` }
    );
    if (owner !== undefined) {
      const all = await held('waiting_login');
      const others = all === undefined || ownerCount === undefined ? undefined : all - ownerCount;
      if (others !== undefined && others > 0) {
        findings.push({
          level: 'warn',
          message: `${others} other background session(s) wait for a login whose account is not recorded`,
          fix: { reason: 'see each session and its fix', command: SESSIONS_COMMAND },
        });
      }
      const gone = await held('not_sent', owner, 'earlier_login');
      if (gone !== undefined && gone > 0) {
        findings.push({
          level: 'warn',
          message: ownerLoginGoneMessage(gone, owner, retentionMs),
          fix: { reason: 'see each session', command: SESSIONS_COMMAND },
        });
      }
    }
  }
  let identity: Identity | null = null;
  try {
    const { owner_hash, api_identity } = answerKeyOf(stored);
    identity = { owner_hash, api_identity };
  } catch {
    // An environment address that is not a URL keys no answer: only the held-for-consent count is reported
  }
  findings.push(...(await consentFindings(stored.project, identity, held)));
  return findings;
}

/** A connection record and no stored destination (an upgraded home): the profile's project, as before, not saved yet. */
async function recordFindings(explicitProfile: string | undefined, held: HeldCount): Promise<AnalyticsProjectFinding[]> {
  const profile = explicitProfile ?? (await coldStartTarget())?.profile ?? (await readConnectionRecord())?.profile;
  const notSaved: AnalyticsProjectFinding = {
    level: 'warn',
    message: `Background destination not saved yet — run ${CONNECT_COMMAND} to save it`,
  };
  const lookup = await lookUpProject(profile);
  if (lookup.kind === 'failed') {
    return [{ level: 'warn', message: unresolvedWarning(lookup.reason, await countUnresolvedStarts()) }, notSaved];
  }
  const project = lookup.project;
  const findings: AnalyticsProjectFinding[] = [
    project
      ? { level: 'ok', message: `Analytics project: ${project} (profile ${profile})` }
      : { level: 'warn', message: noProjectWarning(profile) },
    notSaved,
  ];
  if (project) {
    const identity = await currentEvidenceIdentity(null, { recordedProfile: true });
    findings.push(...(await consentFindings(project, identity, held)));
  }
  return findings;
}

/** A running daemon started by an older CLI: it does not know a stored "no" and may send under an old folder agreement. */
async function olderDaemonFinding(): Promise<AnalyticsProjectFinding | undefined> {
  try {
    const { running, state } = await readDaemonStatus();
    if (!running || !state || !(await isOlderDaemon(state))) return undefined;
    const version = state.version ? ` (${state.version})` : '';
    return {
      level: 'warn',
      message: `The running proxy daemon was started by an older CLI${version}: it does not know a stored consent "no" and may still send under an old folder agreement`,
      fix: { reason: 'replace it with this CLI\'s daemon', command: 'codemie proxy restart' },
    };
  } catch {
    // A daemon whose liveness or version cannot be read is not named: the destination findings stand on their own.
    return undefined;
  }
}

const lineOf = ({ message, fix }: AnalyticsProjectFinding): string =>
  fix ? renderHint({ reason: message, command: fix.command }) : message;

/** {@link analyticsProjectFindings} as printable lines (`message — run: command`). Never throws. */
export async function analyticsProjectLines(opts: { profile?: string } = {}): Promise<string[]> {
  return (await analyticsProjectFindings(opts)).map(lineOf);
}

/** Prints {@link analyticsProjectLines}, warnings in yellow, each line prefixed with `indent`. Never throws. */
export async function printAnalyticsProject(opts: { profile?: string; indent?: string } = {}): Promise<void> {
  for (const finding of await analyticsProjectFindings(opts)) {
    const line = `${opts.indent ?? ''}${lineOf(finding)}`;
    console.log(finding.level === 'warn' ? chalk.yellow(line) : line);
  }
}

/**
 * The background destination (stored, not saved yet, or none) and what waits for it — sessions held for a login or for
 * consent, a running older daemon — as doctor sections, each fix as the section's hint.
 */
export async function analyticsProjectSections(): Promise<Sections> {
  return (await analyticsProjectFindings()).map(({ level, message, fix }) => ({
    id: 'analytics-project' as const,
    status: level === 'ok' ? ('ok' as const) : ('warn' as const),
    message,
    ...(fix ? { hint: renderHint(fix) } : {}),
  }));
}

/**
 * Prints the `analytics-project` sections (or those of `id`) of a doctor composition (or of
 * {@link analyticsProjectSections}) the way {@link printAnalyticsProject} prints its findings: warnings in yellow, a
 * fix hint on the line below.
 */
export function printAnalyticsProjectSections(
  sections: readonly ProxyDoctorSection[],
  indent = '',
  id: ProxyDoctorSection['id'] = 'analytics-project'
): void {
  for (const section of sections) {
    if (section.id !== id) continue;
    const line = `${indent}${section.message}`;
    console.log(section.status === 'ok' ? line : chalk.yellow(line));
    if (section.hint) console.log(chalk.dim(`${indent}  ${section.hint}`));
  }
}

/** The profile's analytics project, or `failed` with the reason when the global config cannot be read or parsed. */
async function lookUpProject(profile: string | undefined): Promise<{ kind: 'ok'; project?: string } | { kind: 'failed'; reason: string }> {
  try {
    return { kind: 'ok', project: await ConfigLoader.analyticsProjectOf(profile) };
  } catch (error) {
    if (error instanceof ConfigurationError) return { kind: 'failed', reason: error.message };
    throw error;
  }
}

function unresolvedWarning(reason: string, held: number): string {
  const waiting = held > 0 ? `; ${held} session start(s) held until it can be read` : '';
  return `Analytics project: unknown (${reason}); new sessions are not recorded until the global config can be read${waiting}`;
}

function noProjectWarning(profile: string | undefined): string {
  const who = profile ? `profile ${profile}` : 'the proxy profile';
  return `Analytics project: none (${who} has no CodeMie project in the global config); sessions fall back to the folder's project`;
}

/**
 * The consent of `project` for one owner and environment: its answer (`yes` / `no`); with none, an earlier "all
 * folders" agreement in `work-consent.json` still counts, while folder-only entries no longer cover the project for
 * new sessions, which wait for consent. Then the governed sessions held for consent, with the command that moves them:
 * `consent grant` while the project has no yes (no answer, or a no), `analytics resend` once a yes stands (a stored
 * yes, or the earlier "all folders" agreement), since granting again changes nothing for them. None of the answer lines
 * without an identity (signed out); a warning instead when the project is not a Latin-1 header value, which no consent
 * covers.
 */
async function consentFindings(project: string, identity: Identity | null, held: HeldCount): Promise<AnalyticsProjectFinding[]> {
  if (rawProjectHeader(project) === undefined) {
    // No consent covers a project the backend cannot receive (`scopeMatches`): say so instead of an answer
    return [{ level: 'warn', message: `Analytics project ${project} is not Latin-1 text, so it cannot be sent and no consent covers it` }];
  }
  const grant = { reason: 'answer for the project', command: CONSENT_GRANT_COMMAND };
  const answer = identity ? await answerFindings(project, identity, grant) : { findings: [], consented: false };
  const findings: AnalyticsProjectFinding[] = [...answer.findings];
  const waiting = await held('waiting_consent');
  if (waiting === undefined) {
    findings.push({ level: 'warn', message: 'Governed sessions waiting for consent could not be counted' });
  } else if (waiting > 0) {
    const fix = answer.consented ? { reason: 'send the held sessions', command: RESEND_COMMAND } : grant;
    findings.push({ level: 'warn', message: `${waiting} governed session(s) waiting for consent`, fix });
  }
  return findings;
}

/** The answer lines of {@link consentFindings}, and whether a yes stands for the project (`consented`). */
async function answerFindings(
  project: string,
  identity: Identity,
  grant: NonNullable<AnalyticsProjectFinding['fix']>
): Promise<{ findings: AnalyticsProjectFinding[]; consented: boolean }> {
  const said = (finding: AnalyticsProjectFinding, consented = false): { findings: AnalyticsProjectFinding[]; consented: boolean } =>
    ({ findings: [finding], consented });
  const answer = await readAnswer({ ...identity, project });
  if (answer === 'unreadable') {
    return said({ level: 'warn', message: `Consent for project ${project}: unknown (${projectConsentPath()} cannot be read)` });
  }
  if (answer !== 'none') {
    return answer.answer === 'yes'
      ? said({ level: 'ok', message: `Consent for project ${project}: yes` }, true)
      : said({ level: 'ok', message: `Consent for project ${project}: no — its governed sessions are not sent` });
  }
  const listed = await listConsents(identity);
  if (listed.kind !== 'ok') return { findings: [], consented: false };
  if (listed.entries.some((entry) => entry.all_folders)) {
    return said({ level: 'ok', message: `Consent for project ${project}: the earlier "all folders" agreement, until the project is answered` }, true);
  }
  if (listed.entries.length > 0) {
    return said({
      level: 'warn',
      message: `Consent for project ${project}: not answered; folder consents no longer cover it for new sessions, which wait for consent`,
      fix: grant,
    });
  }
  return { findings: [], consented: false };
}
